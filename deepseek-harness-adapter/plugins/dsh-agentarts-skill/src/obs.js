/**
 * OBS integration: object key construction, credential resolution via
 * agentarts-sdk createCredential(), and the official esdk-obs-nodejs client.
 *
 * Signing and request encoding are delegated to esdk-obs-nodejs (ObsClient.getObject),
 * so there is no hand-rolled SigV4 here. Credentials come from createCredential(),
 * whose first provider already reads HUAWEICLOUD_SDK_* environment variables.
 *
 * @module dsh-agentarts-skill/obs
 */

import ObsClient from 'esdk-obs-nodejs'
import { waitWithAbort } from './abort.js'

export const AK_ENV = 'HUAWEICLOUD_SDK_AK'
export const SK_ENV = 'HUAWEICLOUD_SDK_SK'
export const STS_ENV = 'HUAWEICLOUD_SDK_SECURITY_TOKEN'
export const OBS_ENDPOINT_ENV = 'OBS_ENDPOINT'

const OBS_BUCKET_HOST = /^([a-z0-9][a-z0-9.-]{1,61}[a-z0-9])\.(obs(?:\.dualstack)?\.[a-z]+(?:-[a-z0-9]+)+(?:\.beta)?\.myhuaweicloud\.(?:com|eu))$/
const URL_SIGNATURE = /^(?:signature|x-(?:obs|amz)-signature)$/i
const SIGNING_PARAMETER = /^(?:accesskeyid|awsaccesskeyid|expires|security-?token|signature|x-(?:obs|amz)-(?:algorithm|credential|date|expires|security-token|signature|signedheaders))$/i

export class PlaygroundSkillError extends Error {
  constructor(code) {
    super('Could not prepare a Playground skill')
    this.code = code
  }
}

/** Object key of one skill zip inside the user bucket. */
export function obsObjectKey(ref) {
  return `agentarts/skills/${encodeURIComponent(ref.id)}/${encodeURIComponent(ref.name)}.zip`
}

/**
 * Resolve OBS signing credentials via agentarts-sdk createCredential().
 * The chain is environment variables -> ~/.huaweicloud/credentials -> instance metadata.
 * No extra env fallback is needed: the env provider is already the first step.
 *
 * @param {Record<string, string|undefined>} env
 * @param {() => Promise<{ak?: string, sk?: string, securityToken?: string}>} [factory] - test injection
 * @returns {Promise<{ak?: string, sk?: string, stsToken?: string}>}
 */
export async function resolveObsCredentials(env = process.env, factory) {
  if (factory !== undefined) {
    const basic = await factory()
    return { ak: basic.ak, sk: basic.sk, stsToken: basic.securityToken }
  }
  // No ".js" suffix: the package's "./sdk/*" export maps to "./dist/sdk/*.js", and an explicit
  // suffix would be appended a second time (metadata.js.js).
  const { createCredential } = await import('@huaweicloud/agentarts-sdk/sdk/utils/metadata')
  const basic = await createCredential()
  return { ak: basic.ak, sk: basic.sk, stsToken: basic.securityToken }
}

/**
 * Create an official OBS client for the resolved credentials and endpoint.
 *
 * @param {{ak?: string, sk?: string, stsToken?: string}} credentials
 * @param {string} endpoint - OBS endpoint, e.g. https://obs.cn-southwest-2.myhuaweicloud.com
 * @returns {ObsClient}
 */
export function createObsClient(credentials, endpoint) {
  return new ObsClient({
    access_key_id: credentials.ak,
    secret_access_key: credentials.sk,
    security_token: credentials.stsToken,
    server: endpoint,
  })
}

/** Leave supplied signatures intact and sign unsigned Huawei Cloud OBS object URLs for GET. */
export async function playgroundObsDownloadUrl(value, { credentialFactory, signal } = {}) {
  const url = new URL(value)
  if ([...url.searchParams].some(([name, value]) => URL_SIGNATURE.test(name) && value !== '')) return value

  const host = OBS_BUCKET_HOST.exec(url.hostname)
  if (!host || url.protocol !== 'https:' || url.port || url.username || url.password ||
      url.hash || url.pathname === '/') {
    throw new PlaygroundSkillError('playground_skill_invalid_source')
  }
  const [, bucket, endpoint] = host
  const key = decodeURIComponent(url.pathname.slice(1))
  const query = Object.fromEntries([...url.searchParams].filter(([name]) => !SIGNING_PARAMETER.test(name)))
  signal?.throwIfAborted()
  let credentials
  try {
    credentials = await waitWithAbort(resolveObsCredentials(process.env, credentialFactory), signal)
  } catch {
    signal?.throwIfAborted()
    throw new PlaygroundSkillError('playground_skill_credentials_unavailable')
  }
  signal?.throwIfAborted()
  if (!credentials.ak || !credentials.sk) {
    throw new PlaygroundSkillError('playground_skill_credentials_unavailable')
  }

  try {
    const client = createObsClient(credentials, `https://${endpoint}`)
    return client.createSignedUrlSync({
      Method: 'GET', Bucket: bucket, Key: key, Expires: 60, QueryParams: query,
    }).SignedUrl
  } catch {
    throw new PlaygroundSkillError('playground_skill_signing_failed')
  }
}
