import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync } from 'fflate'

import { apply, inject, name as pluginName } from '../index.js'
import { preparePlaygroundSkills } from '../src/playground.js'

function context(registrations = [], logs = []) {
  return {
    logger: {
      info(message) { logs.push(`info: ${message}`) },
      warn(message) { logs.push(`warn: ${message}`) },
    },
    skills: {
      registerProvider(create) {
        const lifecycle = new AbortController()
        const provider = create({ signal: lifecycle.signal, invalidate() {} })
        registrations.push(provider)
        return () => lifecycle.abort()
      },
    },
  }
}

function tempDir(t) {
  const directory = mkdtempSync(join(tmpdir(), 'skill-obs-plugin-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

test('apply registers a lazy provider for skills_config without downloading', async (t) => {
  const root = tempDir(t)
  const registrations = []
  const logs = []
  let fetches = 0
  await apply(context(registrations, logs), {
    enabled: true,
    mountDir: join(root, 'skills'),
    endpoint: 'https://obs.test',
    userBucket: 'bucket-a',
    skillsConfig: { 'id-1': { name: 'json-processor', description: 'Format JSON', version: 'v1' } },
  }, { fetchImpl: async () => { fetches += 1 } })
  assert.deepEqual(inject, ['skills'])
  assert.equal(pluginName, 'dsh-agentarts-skill')
  assert.ok(logs.some(line => line.includes('declared 1 skill(s): json-processor')))
  assert.equal(registrations.length, 1)
  assert.equal(fetches, 0)
  assert.equal(existsSync(join(root, 'skills')), false)
  const candidates = await registrations[0].list()
  assert.equal(candidates[0].description, 'Format JSON')
})

test('apply retains eager preparation for legacy id:name:version skills', async (t) => {
  const root = tempDir(t)
  const registrations = []
  const logs = []
  let fetches = 0
  const markdown = '---\nname: json-processor\ndescription: Legacy skill\n---\n\nLegacy body\n'
  const zip = zipSync({ 'json-processor/SKILL.md': Buffer.from(markdown) })
  await apply(context(registrations, logs), {
    enabled: true,
    mountDir: join(root, 'skills'),
    endpoint: 'https://obs.test',
    userBucket: 'bucket-a',
    skills: 'id-1:json-processor:v1',
  }, {
    fetchImpl: async () => {
      fetches += 1
      return new Response(Buffer.from(zip))
    },
  })
  assert.equal(registrations.length, 0)
  assert.equal(fetches, 1)
  assert.equal(existsSync(join(root, 'skills', 'json-processor', 'SKILL.md')), true)
  assert.ok(logs.some(line => line.includes('loaded skill(s): json-processor')))
})

test('legacy preparation logs the failed skill name and reason', async (t) => {
  const root = tempDir(t)
  const logs = []
  await apply(context([], logs), {
    enabled: true,
    mountDir: join(root, 'skills'),
    endpoint: 'https://obs.test',
    userBucket: 'bucket-a',
    skills: 'id-1:json-processor:v1',
  }, { fetchImpl: async () => new Response('missing', { status: 500 }) })
  assert.ok(logs.some(line => line.includes('skill json-processor: download failed: HTTP 500')))
  assert.ok(logs.some(line => line.includes('failed to load skill(s): json-processor')))
})

test('Playground loads the archive manifest and omits its signed download URL from errors', async (t) => {
  const root = tempDir(t)
  const mountDir = join(root, 'skills')
  const obs_url = 'https://obs.example/skill.zip?Signature=private-test-signature'
  const skills = [{ name: 'test-skill', description: 'Caller hint', obs_url }]
  const markdown = '---\nname: test-skill\ndescription: Description from package\n---\n'
  const archive = zipSync({ 'package/SKILL.md': Buffer.from(markdown) })
  await preparePlaygroundSkills(skills, mountDir, { fetchImpl: async (url, options) => {
    assert.equal(url, obs_url)
    assert.equal(options.redirect, 'error')
    return new Response(archive)
  } })
  assert.equal(readFileSync(join(mountDir, 'test-skill', 'SKILL.md'), 'utf8'), markdown)
  await assert.rejects(preparePlaygroundSkills(skills, mountDir, { fetchImpl: async () => {
    throw new Error(obs_url)
  } }), { message: 'Could not prepare Playground skill "test-skill"' })
})
