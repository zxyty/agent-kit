/**
 * Which HTTPS certificates are trusted, beyond the list Node ships: the ones this computer trusts (its certificate
 * store, where a company puts its own root), and single certificates the person accepted for one address.
 */
import { X509Certificate } from 'node:crypto'
import tls from 'node:tls'

let asked = false

/** Trust what this computer trusts, in the whole process. Never throws: without a readable store Node's own list stays. */
export function trustSystemCertificates(): void {
  if (asked) return
  asked = true
  try {
    const own = tls.getCACertificates('default')
    const more = tls.getCACertificates('system').filter(pem => !own.includes(pem))
    if (more.length > 0) tls.setDefaultCACertificates([...own, ...more])
  } catch { /* an older Node, or a store that cannot be read */ }
}

interface Pin { readonly pem: string; readonly fingerprint: string; context?: tls.SecureContext }
let pins = new Map<string, Pin>()
let connecting: typeof tls.connect | undefined

/** `host:port` of an https address; undefined for any other. */
function placeOf(address: string): string | undefined {
  try {
    const u = new URL(address)
    return u.protocol === 'https:' ? `${u.hostname.replace(/^\[|\]$/g, '').toLowerCase()}:${u.port || '443'}` : undefined
  } catch { return undefined }
}

/** The certificate in a PEM text; undefined when it is none. */
export function readCertificate(pem: unknown): X509Certificate | undefined {
  if (typeof pem !== 'string' || pem.length > 32_768 || !pem.startsWith('-----BEGIN CERTIFICATE-----')) return undefined
  try { return new X509Certificate(pem) } catch { return undefined }
}

/**
 * The certificates accepted by hand, each for its own address and nothing else; they replace the ones given before.
 * A connection there is still encrypted and checked: it has to show exactly this certificate, or one trusted anyway.
 */
export function trustCertificates(list: Iterable<{ readonly address: string; readonly certificate: string }>): void {
  const next = new Map<string, Pin>()
  for (const { address, certificate } of list) {
    const place = placeOf(address), read = readCertificate(certificate)
    if (place === undefined || read === undefined) continue
    const before = pins.get(place)
    next.set(place, before?.fingerprint === read.fingerprint256 ? before : { pem: certificate, fingerprint: read.fingerprint256 })
  }
  pins = next
  if (pins.size === 0 || connecting !== undefined) return
  // every client in the process (fetch, its dispatchers, https) comes through here
  const connect = connecting = tls.connect
  tls.connect = function (this: unknown, ...args: unknown[]) {
    const o = args[0] as tls.ConnectionOptions | undefined
    if (pins.size > 0 && o !== null && typeof o === 'object') {
      const host = String(o.servername || o.host || '').replace(/^\[|\]$/g, '').toLowerCase()
      const pin = pins.get(`${host}:${o.port ?? 443}`)
      if (pin !== undefined) {
        pin.context ??= tls.createSecureContext({ ca: [...tls.getCACertificates('default'), pin.pem], allowPartialTrustChain: true })
        args[0] = {
          ...o, secureContext: pin.context,
          checkServerIdentity: (name: string, shown: tls.PeerCertificate) => shown.fingerprint256 === pin.fingerprint ? undefined : (o.checkServerIdentity ?? tls.checkServerIdentity)(name, shown),
        }
      }
    }
    return Reflect.apply(connect, this, args) as tls.TLSSocket
  } as typeof tls.connect
}

/** The certificate accepted for an address, if any. */
export const trustedCertificate = (address: string): string | undefined => pins.get(placeOf(address) ?? '')?.pem

export interface ShownCertificate { readonly pem: string; readonly fingerprint: string; readonly subject: string; readonly issuer: string; readonly validFrom: string; readonly validTo: string; /** Whether its dates hold now. */ readonly current: boolean }

/** The certificate a server shows, whether it is trusted or not; nothing is sent to it. undefined: it shows none. */
export function shownCertificate(address: string, timeoutMs = 5000): Promise<ShownCertificate | undefined> {
  const place = placeOf(address)
  if (place === undefined) return Promise.resolve(undefined)
  const at = place.lastIndexOf(':'), host = place.slice(0, at)
  return new Promise((resolve) => {
    const socket = (connecting ?? tls.connect)({ host, port: Number(place.slice(at + 1)), rejectUnauthorized: false, .../^[\d.]+$|:/.test(host) ? {} : { servername: host } })
    const done = (c?: ShownCertificate): void => { clearTimeout(timer); socket.destroy(); resolve(c) }
    const timer = setTimeout(done, timeoutMs)
    socket.on('error', () => { done() })
    socket.once('secureConnect', () => {
      const c = socket.getPeerX509Certificate()
      if (c === undefined) { done(); return }
      // the name as people read it: CN, else the organisation, else all of it
      const named = (text: string): string => /^CN=(.+)$/m.exec(text)?.[1] ?? /^O=(.+)$/m.exec(text)?.[1] ?? text.replaceAll('\n', ', ')
      const now = Date.now()
      done({ pem: c.toString(), fingerprint: c.fingerprint256, subject: named(c.subject || c.subjectAltName || ''), issuer: named(c.issuer), validFrom: new Date(c.validFrom).toISOString(), validTo: new Date(c.validTo).toISOString(), current: Date.parse(c.validFrom) <= now && now <= Date.parse(c.validTo) })
    })
  })
}
