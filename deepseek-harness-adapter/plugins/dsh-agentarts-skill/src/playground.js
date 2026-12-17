import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fixFrontmatter } from './frontmatter.js'
import { playgroundObsDownloadUrl, PlaygroundSkillError } from './obs.js'
import { extractZip } from './zip.js'
export { PlaygroundSkillError } from './obs.js'

const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024

async function download(url, fetchArchive, signal, credentialFactory) {
  const deadline = AbortSignal.timeout(20_000)
  const downloadSignal = signal ? AbortSignal.any([signal, deadline]) : deadline
  try {
    const downloadUrl = await playgroundObsDownloadUrl(url, { credentialFactory, signal: downloadSignal })
    const response = await fetchArchive(downloadUrl, { redirect: 'error', signal: downloadSignal })
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => {})
      const code = response.status === 401 || response.status === 403 ? 'playground_skill_fetch_denied'
        : response.status === 404 ? 'playground_skill_not_found' : 'playground_skill_fetch_failed'
      throw new PlaygroundSkillError(code)
    }
    const chunks = []
    let total = 0
    for await (const chunk of response.body) {
      total += chunk.byteLength
      if (total > MAX_ARCHIVE_BYTES) throw new PlaygroundSkillError('playground_skill_archive_too_large')
      chunks.push(chunk)
    }
    return Buffer.concat(chunks, total)
  } catch (error) {
    signal?.throwIfAborted()
    if (deadline.aborted) throw new PlaygroundSkillError('playground_skill_fetch_timeout')
    if (error instanceof PlaygroundSkillError) throw error
    // Upstream errors can contain the signed download URL.
    throw new PlaygroundSkillError('playground_skill_fetch_failed')
  }
}

/** Read the name and description from SKILL.md before the filesystem catalog starts. */
export async function preparePlaygroundSkills(skills, mountDir, { fetchImpl = fetch, signal, credentialFactory } = {}) {
  if (!skills.length) return
  mkdirSync(mountDir, { recursive: true })
  for (const skill of skills) {
    const staging = mkdtempSync(join(mountDir, '.playground-'))
    let failureCode = 'playground_skill_prepare_failed'
    try {
      const archive = await download(skill.obs_url, fetchImpl, signal, credentialFactory)
      failureCode = 'playground_skill_invalid_archive'
      const extracted = extractZip(archive, skill, staging)
      failureCode = 'playground_skill_invalid_manifest'
      const { error } = fixFrontmatter(join(extracted, 'SKILL.md'), skill.name)
      if (error) throw new PlaygroundSkillError(failureCode)
      failureCode = 'playground_skill_prepare_failed'
      renameSync(extracted, join(mountDir, skill.name))
    } catch (error) {
      signal?.throwIfAborted()
      if (error instanceof PlaygroundSkillError) throw error
      throw new PlaygroundSkillError(failureCode)
    } finally {
      rmSync(staging, { recursive: true, force: true })
    }
  }
}
