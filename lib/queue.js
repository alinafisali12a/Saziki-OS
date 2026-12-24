// Shared task queues (p-queue). Keeps heavy jobs (yt-dlp, ffmpeg) from competing for the server.
// Tune with env vars: QUEUE_DOWNLOADS (default 2), QUEUE_PROCESS (default 2)
import PQueue from 'p-queue'

const n = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d)

export const downloadQueue = new PQueue({ concurrency: n(process.env.QUEUE_DOWNLOADS, 2) })
export const processQueue = new PQueue({ concurrency: n(process.env.QUEUE_PROCESS, 2) })

/**
 * Run fn through a queue. onWait(position) is called once if the task has to wait.
 * priority: higher runs first (e.g. owner = 10, normal = 0).
 */
export const enqueue = (queue, fn, { priority = 0, onWait } = {}) => {
  if (onWait && (queue.pending >= queue.concurrency || queue.size > 0)) {
    try { onWait(queue.size + 1) } catch {}
  }
  return queue.add(fn, { priority })
}

export const queueStats = () => ({
  downloads: { running: downloadQueue.pending, waiting: downloadQueue.size, concurrency: downloadQueue.concurrency },
  process: { running: processQueue.pending, waiting: processQueue.size, concurrency: processQueue.concurrency }
})
