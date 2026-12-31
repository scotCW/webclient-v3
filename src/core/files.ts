// Remote file browsing and transfers over a file-transfer session.
import { decompress } from './decompress'
import { FileType, Msg } from './proto'
import type { Session } from './session'
import { Emitter } from './util'

export interface RemoteEntry {
  name: string
  type: number
  isDir: boolean
  hidden: boolean
  size: number
  modified: number
}

export interface Transfer {
  id: number
  direction: 'download' | 'upload'
  label: string
  totalBytes: number
  doneBytes: number
  fileCount: number
  state: 'running' | 'done' | 'error' | 'cancelled'
  error?: string
}

type Events = {
  dir: [path: string, entries: RemoteEntry[]]
  transfer: [Transfer]
  error: [string]
}

const BLOCK = 128 * 1024
/** largest file block accepted after decompression (peers send 128 KiB) */
const MAX_BLOCK_OUTPUT = 16 << 20
/** uploads pause while the socket still has this much to send */
const MAX_SOCKET_BACKLOG = 4 << 20
/** a download stops when this much received data is still waiting to be written */
const MAX_WRITE_BACKLOG = 512 << 20

/**
 * Split a file name sent by the peer into path parts, refusing anything that
 * is not a plain relative path. The peer is not trusted to choose locations.
 */
export function safeParts(name: string): string[] {
  const parts = name.split(/[\\/]/)
  const bad = parts.some((p) => !p || p === '.' || p === '..') || name.includes('\0') || /^[A-Za-z]:/.test(name)
  if (bad) throw new Error(`The remote side sent an unsafe file name: ${name.slice(0, 80) || '(empty)'}`)
  return parts
}

const isDirType = (t: number) => t === FileType.Dir || t === FileType.DirLink || t === FileType.DirDrive

function toEntry(e: Msg): RemoteEntry {
  const type = e.entry_type ?? FileType.Dir
  return {
    name: e.name ?? '',
    type,
    isDir: isDirType(type),
    hidden: !!e.is_hidden,
    size: Number(e.size ?? 0),
    modified: Number(e.modified_time ?? 0),
  }
}

/** Where downloaded files are written. */
interface Sink {
  open(path: string[]): Promise<Writer>
}

interface Writer {
  write(data: Uint8Array): Promise<void>
  close(): Promise<void>
  /** drop what was written, leaving any existing file as it was */
  abort(): Promise<void>
}

/** Writes into a folder chosen with the File System Access API. */
function directorySink(root: FileSystemDirectoryHandle): Sink {
  return {
    async open(parts) {
      let dir = root
      for (const p of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(p, { create: true })
      const name = parts[parts.length - 1]
      const existed = await hasEntry(dir, name)
      const handle = await dir.getFileHandle(name, { create: true })
      const writable = await handle.createWritable()
      return {
        write: (data) => writable.write(data as BufferSource),
        close: () => writable.close(),
        abort: async () => {
          await writable.abort()
          // Opening created an empty file; do not leave that behind either.
          if (!existed) await dir.removeEntry(name)
        },
      }
    },
  }
}

/** Whether a folder already has an entry with this name (a file or a folder). */
async function hasEntry(dir: FileSystemDirectoryHandle, name: string): Promise<boolean> {
  const found = (e: unknown) => {
    const kind = (e as DOMException).name
    if (kind === 'NotFoundError') return false
    if (kind === 'TypeMismatchError') return true
    throw e
  }
  return dir.getFileHandle(name).then(() => true, found)
}

/** Fallback: collect each file in memory and hand it to the browser's downloads. */
const blobSink: Sink = {
  async open(parts) {
    const chunks: Uint8Array[] = []
    return {
      write: async (data) => {
        chunks.push(data)
      },
      close: async () => {
        const url = URL.createObjectURL(new Blob(chunks as BlobPart[]))
        const a = document.createElement('a')
        a.href = url
        a.download = parts[parts.length - 1]
        a.click()
        setTimeout(() => URL.revokeObjectURL(url), 30000)
      },
      abort: async () => {
        chunks.length = 0
      },
    }
  },
}

interface DownloadJob {
  kind: 'download'
  transfer: Transfer
  files: RemoteEntry[]
  sink: Sink
  current: { num: number; writer: Writer; received: number } | null
  /** sizes the peer announced right before sending each file; newer than the listing */
  sizes: Map<number, number>
  /** bytes received but not written yet */
  backlog: number
  /** file numbers below this are finished and may not be written again */
  nextNum: number
  /** name for a single-file download; null for a folder, whose listing has the names */
  singleName: string | null
  /** blocks are written strictly one after another */
  queue: Promise<void>
}

interface UploadJob {
  kind: 'upload'
  transfer: Transfer
  files: { file: File; name: string }[]
  next: number
  /** the user's answer about files that already exist remotely, once asked */
  overwrite?: boolean
}

export class FileBrowser extends Emitter<Events> {
  private jobs = new Map<number, DownloadJob | UploadJob>()
  cwd = ''
  separator = '/'
  showHidden = false
  private unsubscribe: (() => void)[]
  /** rejects create/remove/rename calls still waiting for a reply */
  private waiting = new Set<(e: Error) => void>()

  constructor(
    private session: Session,
    /** asks the user a yes/no question */
    private ask: (question: string) => boolean = (q) => confirm(q),
    /** first job id; continue from an earlier browser's `lastId` to keep ids unique */
    private nextId = 1,
  ) {
    super()
    this.unsubscribe = [session.on('file', (fr) => this.onResponse(fr)), session.on('closed', () => this.disconnected())]
  }

  get lastId() {
    return this.nextId - 1
  }

  dispose() {
    this.unsubscribe.forEach((off) => off())
    this.disconnected()
  }

  /** Nothing more will arrive: end every transfer and drop partial files. */
  private disconnected() {
    for (const job of [...this.jobs.values()]) this.fail(job, new Error('Disconnected before the transfer finished'))
    for (const reject of [...this.waiting]) reject(new Error('Disconnected'))
  }

  setPlatform(platform: string) {
    this.separator = /windows/i.test(platform) ? '\\' : '/'
  }

  join(dir: string, name: string) {
    if (!dir) return name
    return dir.endsWith('/') || dir.endsWith('\\') ? dir + name : dir + this.separator + name
  }

  parent(dir: string) {
    const trimmed = dir.replace(/[\\/]+$/, '')
    const i = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
    if (i < 0) return ''
    if (i === 0) return '/'
    const p = trimmed.slice(0, i)
    return /^[A-Za-z]:$/.test(p) ? p + '\\' : p
  }

  readDir(path: string) {
    this.session.fileAction({ read_dir: { path, include_hidden: this.showHidden } })
  }

  /** Run a create/remove/rename action and wait for its done/error reply. */
  private simple(action: Msg): Promise<void> {
    return new Promise((resolve, reject) => {
      const id = this.nextId++
      const key = Object.keys(action)[0]
      action[key].id = id
      const settle = (e?: Error) => {
        off()
        this.waiting.delete(settle)
        if (e) reject(e)
        else resolve()
      }
      const off = this.session.on('file', (fr) => {
        const r = fr[fr.union]
        if (r?.id !== id) return
        settle(fr.union === 'error' ? new Error(r.error || 'Failed') : undefined)
      })
      this.waiting.add(settle)
      this.session.fileAction(action)
    })
  }

  mkdir(path: string) {
    return this.simple({ create: { path } })
  }

  rename(path: string, newName: string) {
    return this.simple({ rename: { path, new_name: newName } })
  }

  remove(path: string, isDir: boolean) {
    return isDir ? this.simple({ remove_dir: { path, recursive: true } }) : this.simple({ remove_file: { path, file_num: 0 } })
  }

  /** Download a remote file or folder. Prompts for a target folder when the browser supports it. */
  async download(path: string, name: string, isDir: boolean) {
    let sink: Sink = blobSink
    const picker = (window as unknown as { showDirectoryPicker?: (o?: unknown) => Promise<FileSystemDirectoryHandle> }).showDirectoryPicker
    if (picker) {
      try {
        safeParts(name)
        const root = await picker({ mode: 'readwrite', id: 'webclient-downloads' })
        if (await hasEntry(root, name)) {
          const question = isDir
            ? `“${name}” already exists in that folder. Download into it and replace files that have the same names?`
            : `“${name}” already exists in that folder. Replace it?`
          if (!this.ask(question)) return
        }
        sink = directorySink(isDir ? await root.getDirectoryHandle(name, { create: true }) : root)
      } catch (e) {
        if ((e as DOMException).name !== 'AbortError') this.emit('error', e instanceof Error ? e.message : String(e))
        return
      }
    } else if (isDir) {
      this.emit('error', 'This browser can only download folders file by file; each file will be saved separately.')
    }
    const id = this.nextId++
    const transfer: Transfer = { id, direction: 'download', label: name, totalBytes: 0, doneBytes: 0, fileCount: 0, state: 'running' }
    this.jobs.set(id, { kind: 'download', transfer, files: [], sink, current: null, sizes: new Map(), backlog: 0, nextNum: 0, singleName: isDir ? null : name, queue: Promise.resolve() })
    this.emit('transfer', transfer)
    this.session.fileAction({ send: { id, path, include_hidden: this.showHidden, file_num: 0 } })
  }

  /** Upload local files into a remote folder. `relative` names may contain subfolders. */
  upload(remoteDir: string, files: { file: File; name: string }[], label: string) {
    if (!files.length) return
    const id = this.nextId++
    const totalBytes = files.reduce((n, f) => n + f.file.size, 0)
    const transfer: Transfer = { id, direction: 'upload', label, totalBytes, doneBytes: 0, fileCount: files.length, state: 'running' }
    this.jobs.set(id, { kind: 'upload', transfer, files, next: 0 })
    this.emit('transfer', transfer)
    this.session.fileAction({
      receive: {
        id,
        path: remoteDir,
        file_num: 0,
        total_size: totalBytes,
        files: files.map((f) => ({
          entry_type: FileType.File,
          name: f.name,
          size: f.file.size,
          modified_time: Math.floor(f.file.lastModified / 1000),
        })),
      },
    })
    this.sendDigest(id)
  }

  cancel(id: number) {
    const job = this.jobs.get(id)
    if (!job) return
    this.session.fileAction({ cancel: { id } })
    this.finish(job, 'cancelled')
  }

  // --------------------------------------------------------- responses

  private onResponse(fr: Msg) {
    switch (fr.union) {
      case 'dir':
        this.onDir(fr.dir)
        break
      case 'digest':
        this.onDigest(fr.digest)
        break
      case 'block':
        this.onBlock(fr.block)
        break
      case 'done': {
        const job = this.jobs.get(fr.done.id)
        if (job?.kind === 'download') job.queue = job.queue.then(() => this.completeDownload(job))
        else if (job) this.finish(job, 'done')
        break
      }
      case 'error': {
        const job = this.jobs.get(fr.error.id)
        if (job) {
          // Peers go on with the next file after an error, so tell them to stop.
          this.fail(job, new Error(fr.error.error || 'Transfer failed'))
        } else if (!fr.error.id) {
          this.emit('error', fr.error.error || 'File operation failed')
        }
        break
      }
    }
  }

  private onDir(d: Msg) {
    const job = this.jobs.get(d.id)
    const entries: RemoteEntry[] = (d.entries ?? []).map(toEntry)
    if (job?.kind === 'download' && job.files.length === 0) {
      try {
        if (job.singleName !== null) {
          // One file was asked for. Its listing has no name, and one that has is ignored.
          if (entries.length > 1) throw new Error('The remote side offered more files than requested')
        } else {
          entries.forEach((e) => safeParts(e.name))
        }
      } catch (e) {
        this.fail(job, e)
        return
      }
      // The listing of every file in a download job.
      job.files = entries
      job.transfer.fileCount = entries.length
      job.transfer.totalBytes = entries.reduce((n, e) => n + e.size, 0)
      this.emit('transfer', job.transfer)
      if (!entries.length) this.finish(job, 'done')
      return
    }
    if (!job) {
      this.cwd = d.path ?? ''
      this.emit('dir', this.cwd, entries.sort(sortEntries))
    }
  }

  private onDigest(dg: Msg) {
    const job = this.jobs.get(dg.id)
    if (!job) return
    if (job.kind === 'download') {
      const num: number = dg.file_num ?? 0
      job.sizes.set(num, Number(dg.file_size ?? 0))
      // Ask for the next file only once the previous ones are written, so a slow disk
      // holds the peer back. Always fetch the whole file; there is no local copy to resume from.
      job.queue = job.queue.then(() => {
        if (job.transfer.state === 'running') this.session.fileAction({ send_confirm: { id: dg.id, file_num: num, offset_blk: 0 } })
      })
    } else {
      // The remote file already exists and differs.
      const num: number = dg.file_num ?? 0
      if (!job.files[num]) return
      job.overwrite ??= this.ask(
        `“${job.files[num].name}” already exists on the remote device. Replace it${job.files.length > 1 ? ', and any other files in this upload that already exist' : ''}?`,
      )
      if (!job.overwrite) {
        this.session.fileAction({ send_confirm: { id: dg.id, file_num: num, skip: true } })
        this.skipUpload(job, num)
        return
      }
      this.session.fileAction({ send_confirm: { id: dg.id, file_num: dg.file_num ?? 0, offset_blk: 0 } })
      void this.sendFile(job, dg.file_num ?? 0)
    }
  }

  private onBlock(b: Msg) {
    const job = this.jobs.get(b.id)
    if (job?.kind !== 'download') return
    const size: number = b.data?.length ?? 0
    job.backlog += size
    // Browsers cannot pause a WebSocket, so give up before the page runs out of memory.
    if (job.backlog > MAX_WRITE_BACKLOG) {
      this.fail(job, new Error('Data arrives faster than it can be saved here'))
      return
    }
    job.queue = job.queue
      .then(() => this.writeBlock(job, b))
      .catch((e) => this.fail(job, e))
      .then(() => void (job.backlog -= size))
  }

  private async writeBlock(job: DownloadJob, b: Msg) {
    if (job.transfer.state !== 'running') return
    const num: number = b.file_num ?? 0
    if (job.current && job.current.num !== num) await this.closeCurrent(job)
    if (!job.current) {
      const entry = job.files[num]
      if (!entry || num < job.nextNum) throw new Error('The remote side sent data for an unexpected file')
      const path = job.singleName !== null ? [job.singleName] : safeParts(entry.name)
      job.current = { num, writer: await job.sink.open(path), received: 0 }
    }
    let data: Uint8Array = b.data ?? new Uint8Array()
    if (!data.length) {
      // An empty block ends the current file.
      await this.closeCurrent(job)
      return
    }
    if (b.compressed) data = decompress(data, MAX_BLOCK_OUTPUT)
    await job.current.writer.write(data)
    // Cancelled while writing: finish() has queued the clean-up.
    if (job.transfer.state !== 'running') return
    job.current.received += data.length
    job.transfer.doneBytes += data.length
    this.emit('transfer', job.transfer)
  }

  /** Commit the current file, but only if all of it arrived. */
  private async closeCurrent(job: DownloadJob) {
    const c = job.current
    if (!c) return
    // More than announced is fine: the file grew while it was being read.
    const expected = job.sizes.get(c.num) ?? job.files[c.num].size
    if (c.received < expected) {
      const name = job.singleName ?? job.files[c.num].name
      throw new Error(`“${name}” is incomplete: received ${c.received} of ${expected} bytes`)
    }
    await c.writer.close()
    job.nextNum = c.num + 1
    job.current = null
  }

  private async completeDownload(job: DownloadJob) {
    if (job.transfer.state !== 'running') return
    try {
      await this.closeCurrent(job)
      if (job.nextNum < job.files.length || !job.files.length) {
        throw new Error(`The remote side stopped after ${job.nextNum} of ${job.files.length} files`)
      }
      this.finish(job, 'done')
    } catch (e) {
      this.fail(job, e)
    }
  }

  private sendDigest(id: number) {
    const job = this.jobs.get(id)
    if (!job || job.kind !== 'upload') return
    if (job.next >= job.files.length) {
      this.session.send({ file_response: { done: { id, file_num: job.files.length - 1 } } })
      return
    }
    const f = job.files[job.next]
    // Wait for the peer's confirm (or skip) before sending this file.
    this.awaitConfirm(id, job.next)
    this.session.send({
      file_response: {
        digest: {
          id,
          file_num: job.next,
          last_modified: Math.floor(f.file.lastModified / 1000),
          file_size: f.file.size,
          is_upload: true,
        },
      },
    })
  }

  /** Peers answer an upload digest with a send_confirm file action. */
  private awaitConfirm(id: number, fileNum: number) {
    const off = this.session.onFileAction((fa) => {
      if (fa.union !== 'send_confirm' || fa.send_confirm.id !== id || (fa.send_confirm.file_num ?? 0) !== fileNum) return
      off()
      const job = this.jobs.get(id)
      if (!job || job.kind !== 'upload') return
      if (fa.send_confirm.union === 'skip' && fa.send_confirm.skip) {
        this.skipUpload(job, fileNum)
      } else {
        void this.sendFile(job, fileNum)
      }
    })
  }

  private skipUpload(job: UploadJob, fileNum: number) {
    job.transfer.doneBytes += job.files[fileNum].file.size
    job.next = fileNum + 1
    this.emit('transfer', job.transfer)
    this.sendDigest(job.transfer.id)
  }

  private async sendFile(job: UploadJob, fileNum: number) {
    const f = job.files[fileNum].file
    const id = job.transfer.id
    try {
      if (f.size === 0) {
        this.session.send({ file_response: { block: { id, file_num: fileNum, data: new Uint8Array(), compressed: false } } })
      }
      for (let off = 0; off < f.size; off += BLOCK) {
        if (job.transfer.state !== 'running') return
        const data = new Uint8Array(await f.slice(off, off + BLOCK).arrayBuffer())
        this.session.send({ file_response: { block: { id, file_num: fileNum, data, compressed: false } } })
        job.transfer.doneBytes += data.length
        this.emit('transfer', job.transfer)
        // Yield to the UI, and wait for the socket so a large file does not pile up in memory.
        do await new Promise((r) => setTimeout(r, this.session.sendBacklog > MAX_SOCKET_BACKLOG ? 20 : 0))
        while (this.session.sendBacklog > MAX_SOCKET_BACKLOG && job.transfer.state === 'running')
      }
    } catch (e) {
      this.fail(job, e)
      return
    }
    job.next = fileNum + 1
    this.sendDigest(id)
  }

  /** Stop a transfer because of an error on this side. */
  private fail(job: DownloadJob | UploadJob, e: unknown) {
    if (job.transfer.state !== 'running') return
    job.transfer.error = e instanceof Error ? e.message : String(e)
    this.session.fileAction({ cancel: { id: job.transfer.id } })
    this.finish(job, 'error')
  }

  private finish(job: DownloadJob | UploadJob, state: Transfer['state']) {
    if (job.transfer.state !== 'running') return
    job.transfer.state = state
    // A file can have changed size since the listing; what arrived is the truth.
    if (state === 'done' && job.kind === 'download') job.transfer.totalBytes = job.transfer.doneBytes
    else if (state === 'done') job.transfer.doneBytes = job.transfer.totalBytes
    this.jobs.delete(job.transfer.id)
    if (job.kind === 'download' && state !== 'done') {
      // Do not leave a half-written file behind.
      job.queue = job.queue.then(async () => {
        await job.current?.writer.abort().catch(() => undefined)
        job.current = null
      })
    }
    this.emit('transfer', job.transfer)
    if (job.kind === 'upload' && state === 'done') this.readDir(this.cwd)
  }
}

function sortEntries(a: RemoteEntry, b: RemoteEntry) {
  if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
  return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
}
