import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fixFrontmatter } from './frontmatter.js'
import { extractZip } from './zip.js'

const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024

async function download(url, fetchArchive, signal) {
  const deadline = AbortSignal.timeout(20_000)
  const response = await fetchArchive(url, { redirect: 'error',
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline })
  if (!response.ok || !response.body) throw new Error('Skill archive download failed')
  const chunks = []
  let total = 0
  for await (const chunk of response.body) {
    total += chunk.byteLength
    if (total > MAX_ARCHIVE_BYTES) throw new Error('Skill archive exceeds download size limit')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, total)
}

/** Read the name and description from SKILL.md before the filesystem catalog starts. */
export async function preparePlaygroundSkills(skills, mountDir, { fetchImpl = fetch, signal } = {}) {
  if (!skills.length) return
  mkdirSync(mountDir, { recursive: true })
  for (const skill of skills) {
    const staging = mkdtempSync(join(mountDir, '.playground-'))
    try {
      const archive = await download(skill.obs_url, fetchImpl, signal)
      const extracted = extractZip(archive, skill, staging)
      const { error } = fixFrontmatter(join(extracted, 'SKILL.md'), skill.name)
      if (error) throw new Error('Invalid skill manifest')
      renameSync(extracted, join(mountDir, skill.name))
    } catch {
      signal?.throwIfAborted()
      // Do not attach the upstream error: the download URL carries an access signature.
      throw new Error(`Could not prepare Playground skill "${skill.name}"`)
    } finally {
      rmSync(staging, { recursive: true, force: true })
    }
  }
}
