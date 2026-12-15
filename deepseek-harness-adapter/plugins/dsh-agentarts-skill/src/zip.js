/**
 * ZIP helpers for skill bundles, backed by fflate.
 *
 * @module dsh-agentarts-skill/zip
 */

import { unzipSync } from 'fflate'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const MAX_ZIP_ENTRIES = 500
export const MAX_ENTRY_BYTES = 32 * 1024 * 1024
export const MAX_TOTAL_BYTES = 128 * 1024 * 1024

/**
 * Read every file entry of a zip buffer (directories excluded).
 *
 * @param {Buffer|Uint8Array} buffer - raw zip bytes
 * @returns {Array<{path: string, data: Buffer}>} inflated file entries
 */
export function readZipEntries(buffer) {
  let count = 0
  let total = 0
  const entries = unzipSync(buffer, { filter(entry) {
    if (++count > MAX_ZIP_ENTRIES) throw new Error(`zip has too many entries (${count})`)
    assertSafeEntry(entry.name, entry.originalSize)
    total += entry.originalSize
    if (total > MAX_TOTAL_BYTES) throw new Error('zip expands beyond size limit')
    return !entry.name.endsWith('/')
  } })
  return Object.entries(entries)
    .map(([path, data]) => ({ path, data: Buffer.from(data) }))
}

/**
 * Guard against zip-slip and resource exhaustion before an entry is written.
 *
 * @param {string} relativePath - entry path relative to the extraction root
 * @param {number} size - inflated byte length
 */
export function assertSafeEntry(relativePath, size) {
  if (relativePath.includes('..') || relativePath.startsWith('/') || relativePath.includes(':')) {
    throw new Error(`unsafe zip entry path: ${relativePath}`)
  }
  if (relativePath.includes('\\')) throw new Error(`backslash in zip entry path: ${relativePath}`)
  if (size > MAX_ENTRY_BYTES) throw new Error(`zip entry too large: ${relativePath}`)
}

/**
 * Extract one downloaded zip into a mount directory.
 *
 * Layout A ("<name>/SKILL.md") extracts into the mount root; layout B
 * ("SKILL.md" at zip root) extracts into mount/<skillName>. Callers use a
 * staging mount and publish the returned directory after validation.
 *
 * @param {Buffer} bytes - raw zip bytes
 * @param {{name: string}} ref - skill reference
 * @param {string} mountDir - extraction root
 * @returns {string} directory that now contains SKILL.md
 */
export function extractZip(bytes, ref, mountDir) {
  const entries = readZipEntries(bytes)
  const skillMd = entries.map((entry) => entry.path).find((path) => path === 'SKILL.md' || path.endsWith('/SKILL.md'))
  if (skillMd === undefined) throw new Error('zip contains no SKILL.md')
  const prefix = skillMd.slice(0, skillMd.length - 'SKILL.md'.length)
  const targetRoot = prefix === '' ? ref.name : prefix.replace(/\/$/, '')
  assertSafeEntry(targetRoot, 0)
  let total = 0
  for (const entry of entries) {
    if (prefix !== '' && !entry.path.startsWith(prefix)) continue
    const rel = prefix === '' ? entry.path : entry.path.slice(prefix.length)
    if (rel === '') continue
    assertSafeEntry(rel, entry.data.byteLength)
    total += entry.data.byteLength
    if (total > MAX_TOTAL_BYTES) throw new Error('zip expands beyond size limit')
    const dest = join(mountDir, targetRoot, rel)
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, entry.data)
  }
  return join(mountDir, targetRoot)
}
