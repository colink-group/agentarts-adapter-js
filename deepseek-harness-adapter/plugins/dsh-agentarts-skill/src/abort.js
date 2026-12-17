/** Stop waiting without cancelling shared work or losing a late rejection from the SDK. */
export async function waitWithAbort(work, signal) {
  if (signal === undefined) return work
  let onAbort
  const cancelled = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason ?? new Error('skill lookup aborted'))
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([cancelled, work])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}
