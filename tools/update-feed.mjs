// The same trust anchor and release channel are used by the app and the publisher.
import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto'
import { createReadStream, lstatSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const config = JSON.parse(readFileSync(new URL('./update-channel.json',import.meta.url),'utf8'))
export const {repository, repositoryId, manifest} = config
export const feedUrl = 'https://github.com/' + repository + '/releases/latest/download/' + manifest
const pub = createPublicKey({key:Buffer.from(config.publicKey,'base64'),format:'der',type:'spki'})
const names = {windows:'Windows-x64.exe', android:'Android.apk', mac:'macOS-arm64.dmg'}
// The transition installers are served by Drive only. Never publish them a second time.
const lastDrive = {windows:'1.4.1',android:'1.3.1',mac:'1.3.1'}
const versionPattern = /^(?:0|[1-9][0-9]{0,4})(?:\.(?:0|[1-9][0-9]{0,4})){2}$/

export function target(platform, version) {
    if (!Object.hasOwn(names, platform) || typeof version !== 'string' || !versionPattern.test(version)) {
        throw Error('Wymagana platforma windows, android lub mac i wersja x.y.z.')
    }
    const tag = platform + '-v' + version
    const name = 'Sonora-' + version + '-' + names[platform]
    return {tag, name, url:'https://github.com/' + repository + '/releases/download/' + tag + '/' + name}
}

function newer(version, previous) {
    const a=version.split('.').map(Number), b=previous.split('.').map(Number)
    const i=a.findIndex((value,i)=>value!==b[i])
    return i!==-1 && a[i]>b[i]
}

export function checkRecord(platform, record) {
    const {version, size, sha256, notes} = record
    target(platform,version)
    if (!newer(version,lastDrive[platform])) {
        throw Error('W GitHub Releases opublikuj wersję nowszą niż ostatnia z Dysku Google ('+lastDrive[platform]+').')
    }
    if (!Number.isSafeInteger(size) || size<1 || size>2_000_000_000 ||
        typeof sha256!=='string' || !/^[a-f0-9]{64}$/.test(sha256) ||
        typeof notes!=='string' || !notes.trim() || notes.length>500 ||
        Object.keys(record).some(key=>!['version','size','sha256','notes','versionCode','deltas'].includes(key))) {
        throw Error('Niepoprawne metadane aktualizacji dla ' + platform + '.')
    }
    if (Object.hasOwn(record,'versionCode') && (platform!=='android' ||
        !Number.isSafeInteger(record.versionCode) || record.versionCode<=5 || record.versionCode>2147483647)) {
        throw Error('Niepoprawny versionCode aplikacji Android.')
    }
    if (Object.hasOwn(record,'deltas')) {
        const {deltas}=record
        if (!Array.isArray(deltas) || !deltas.length || deltas.length>5) throw Error('Niepoprawna liczba aktualizacji.')
        for (const [i,d] of deltas.entries()) {
            target(platform,d.from)
            target(platform,d.version)
            if (!newer(d.version,d.from) || (i && d.from!==deltas[i-1].version) ||
                Object.keys(d).some(k=>!['from','version','size','sha256','expanded','output'].includes(k)) ||
                ![d.size,d.expanded].every(n=>Number.isSafeInteger(n) && n>0 && n<=2_000_000_000) ||
                ![d.sha256,d.output].every(h=>typeof h==='string' && /^[a-f0-9]{64}$/.test(h))) {
                throw Error('Niepoprawne metadane aktualizacji różnicowej.')
            }
        }
        const last=deltas.at(-1)
        if (last.version!==version || last.size>=size ||
            (platform!=='mac' && (last.output!==sha256 || last.expanded!==size))) {
            throw Error('Aktualizacja różnicowa nie odpowiada instalatorowi.')
        }
    }
}

export function emptyFeed() {
    return {schema:2, repository, releases:{}}
}

function validate(data) {
    if (data.schema!==2 || data.repository!==repository || !data.releases ||
        typeof data.releases!=='object' || Array.isArray(data.releases)) throw Error('Niepoprawny kanał aktualizacji.')
    for (const [platform,record] of Object.entries(data.releases)) checkRecord(platform,record)
    return data
}

export function readFeed(text, {legacyCheck=false}={}) {
    if (Buffer.byteLength(text)>32768) throw Error('Zbyt duży plik wersji.')
    const {payload,signature} = JSON.parse(text)
    if (typeof payload!=='string' || typeof signature!=='string' ||
        !verify('sha256',Buffer.from(payload),pub,Buffer.from(signature,'base64'))) {
        throw Error('Niepoprawny podpis pliku wersji.')
    }
    const data=JSON.parse(payload)
    // Historical files can be checked locally, but are never copied to GitHub.
    if (data.schema===1 && legacyCheck) return data
    return validate(data)
}

export function nextFeed(previous,platform,record) {
    validate(previous)
    checkRecord(platform,record)
    const current=previous.releases[platform]
    if (current && !newer(record.version,current.version)) {
        throw Error('Wydanie musi być nowsze niż ' + current.version + ' dla ' + platform + '.')
    }
    if (platform==='android' && record.versionCode!==undefined && record.versionCode<=(current?.versionCode??5)) {
        throw Error('Zwiększ versionCode aplikacji Android.')
    }
    return {...emptyFeed(),releases:{...previous.releases,[platform]:record}}
}

// Only the protected environment supplies the key. A configuration check never signs anything.
export function signingKey() {
    if (!process.env.SONORA_FEED_KEY_PEM) throw Error('Brak klucza listy w środowisku publikacji.')
    const key=createPrivateKey(process.env.SONORA_FEED_KEY_PEM)
    delete process.env.SONORA_FEED_KEY_PEM
    if (!pub.equals(createPublicKey(key))) throw Error('Klucz podpisu nie pasuje do zainstalowanych wersji Sonory.')
    return key
}

export function signFeed(data) {
    const payload=JSON.stringify(validate(data))
    const signature=sign('sha256',Buffer.from(payload),signingKey()).toString('base64')
    const text=JSON.stringify({payload,signature})+'\n'
    readFeed(text)
    return text
}

export async function fileInfo(path) {
    const stat=lstatSync(path)
    if (!stat.isFile() || stat.size<1 || stat.size>2_000_000_000) throw Error('Nieprawidłowy plik lub rozmiar instalatora.')
    const hash=createHash('sha256')
    for await (const chunk of createReadStream(path)) hash.update(chunk)
    return {size:stat.size,sha256:hash.digest('hex')}
}

if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
    const [action,file]=process.argv.slice(2)
    if (action!=='check' || !file) throw Error('Użycie: node tools/update-feed.mjs check plik.json')
    const data=readFeed(readFileSync(file,'utf8'),{legacyCheck:true})
    console.log('Podpis poprawny. Format',data.schema)
    for (const [platform,record] of Object.entries(data.releases)) console.log(platform,record.version,record.sha256)
}
