// The same draft is checked on a disposable runner and published on a fresh one.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, lstatSync, closeSync, fstatSync, mkdtempSync, openSync, readSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { checkRecord, feedUrl, fileInfo, manifest, nextFeed, readFeed,
    repository, repositoryId, signFeed, signingKey, target } from './update-feed.mjs'

import { makeDelta } from './delta.mjs'
import { makeMacUpload, restoreMacUpload } from './mac-upload.mjs'

const sha256=bytes=>createHash('sha256').update(bytes).digest('hex')

function requireValue(condition,message) {
    if (!condition) throw Error(message)
}

function gh(...args) {
    const env={...process.env,GH_HOST:'github.com',GH_PROMPT_DISABLED:'1'}
    delete env.SONORA_FEED_KEY_PEM
    delete env.SONORA_FEED_KEY
    return execFileSync('gh',args,{encoding:'utf8',env,maxBuffer:32*1024*1024,stdio:['ignore','pipe','inherit']})
}

function api(path='') {
    return JSON.parse(gh('api','repos/'+repository+path))
}

function releases() {
    return JSON.parse(gh('api','repos/'+repository+'/releases?per_page=100','--paginate','--slurp')).flat()
}

function checkRepo() {
    const info=api()
    requireValue(info.full_name===repository && info.id===repositoryId && info.private===false &&
        !info.archived && info.default_branch==='main','Sprawdź repozytorium wydań, widoczność i gałąź main.')
    return info
}

export function checkAsset(assets,name,expected) {
    const asset=assets.find(a=>a.name===name)
    requireValue(asset?.state==='uploaded' && asset.size===expected.size &&
        asset.digest==='sha256:'+expected.sha256,'Brak pliku lub niezgodny rozmiar albo SHA-256 w GitHub Releases: '+name)
}

function checkTag(tag) {
    const refs=api('/git/matching-refs/tags/'+tag)
    requireValue(!refs.some(r=>r.ref==='refs/tags/'+tag),'Istnieje już tag '+tag+'.')
}

function draft(tag) {
    const found=releases().filter(release=>release.tag_name===tag)
    requireValue(found.length===1 && found[0].draft && !found[0].prerelease &&
        found[0].target_commitish==='main','Brak jednoznacznego szkicu '+tag+' dla main.')
    return found[0]
}

function checkFormat(platform,version,path) {
    const fd=openSync(path,'r')
    try {
        const marker={windows:'MZ',android:'PK\x03\x04',mac:'koly'}[platform]
        const buffer=Buffer.alloc(marker.length)
        const offset=platform==='mac' ? fstatSync(fd).size-512 : 0
        requireValue(offset>=0 && readSync(fd,buffer,0,buffer.length,offset)===buffer.length &&
            buffer.toString('latin1')===marker,'Plik nie jest instalatorem wybranej platformy.')
        // The NSIS stub contains the UTF-16 ProductVersion set in Sonora.nsi.
        if (platform==='windows') {
            const header=Buffer.alloc(256*1024)
            const end=readSync(fd,header,0,header.length,0)
            const metadata=header.toString('utf16le',0,end)
            requireValue(metadata.includes('Instalator Sonora\0') &&
                metadata.match(/ProductVersion\0+([0-9.]+)\0/)?.[1]===version,
                'Niezgodna wersja w instalatorze Windows.')
        }
    } finally { closeSync(fd) }
}

export async function inspect(buildInfo,path,expected) {
    const {name,platform,version}=buildInfo
    requireValue(basename(path)===name,'Oczekiwana nazwa instalatora: '+name)
    const info=await fileInfo(path)
    checkRecord(platform,{...info,version,notes:'Kontrola'})
    checkFormat(platform,version,path)
    if (expected!==undefined) requireValue(info.sha256===expected,'SHA-256 instalatora różni się od wskazanego przez wydawcę.')
    return info
}

async function baseImage(previous,folder,cache) {
    const old=target('mac',previous.version)
    const cached=cache && join(cache,old.name)
    const path=cached && lstatSync(cached,{throwIfNoEntry:false})?cached:join(folder,old.name)
    if (!lstatSync(path,{throwIfNoEntry:false})) {
        gh('release','download',old.tag,'--repo',repository,'--pattern',old.name,'--output',path)
    }
    const actual=await fileInfo(path)
    requireValue(actual.size===previous.size && actual.sha256===previous.sha256,'Niezgodny źródłowy DMG '+old.name)
    return path
}

function transport(previous,version,sha256) {
    return {from:previous.version,base:previous.sha256,version,sha256}
}

export async function stage(info,{full=false}={}) {
    const {path,tag,name,platform,version}=info
    const digest=await inspect(info,path)
    requireValue(checkRepo().permissions?.push===true,'Brak prawa zapisu do '+repository+'.')
    const {feed}=await currentFeed()
    nextFeed(feed,platform,{version,...digest,notes:'Kontrola'})
    checkTag(tag)
    requireValue(!releases().some(r=>r.tag_name===tag),'Istnieje już szkic lub wydanie '+tag+'.')
    const create=(file,check)=>{
        gh('release','create',tag,file,'--repo',repository,'--draft','--target','main','--title',tag,
            '--notes','Pliki do weryfikacji przez GitHub Actions. Pozostaw jako szkic.')
        checkAsset(draft(tag).assets,basename(file),check)
    }
    if (platform==='mac' && !full) {
        const previous=feed.releases.mac
        requireValue(previous,'Brak poprzedniego DMG. Użyj release:stage -- mac --full.')
        const dir=mkdtempSync(join(tmpdir(),'sonora-stage-'))
        try {
            const base=await baseImage(previous,dir,dirname(path))
            const patch=join(dir,name+'.upload')
            const delta=await makeMacUpload(base,path,patch,transport(previous,version,digest.sha256))
            requireValue(delta.size<digest.size,'Różnica nie jest mniejsza. Użyj release:stage -- mac --full.')
            console.log('Wysyłam różnicę DMG',delta.size,'bajtów zamiast',digest.size)
            create(patch,delta)
        } finally { rmSync(dir,{recursive:true,force:true}) }
    } else create(path,digest)
    console.log('Szkic gotowy:',tag,'\nSystem:',platform,'\nWersja:',version,'\nSHA-256:',digest.sha256)
    console.log('Wybierz tryb publish w https://github.com/'+repository+'/actions/workflows/publish-update.yml')
}

export function candidate(info,expected,notes,release,delta) {
    const {assets}=release
    requireValue(release.draft && !release.prerelease && release.tag_name===info.tag &&
        release.target_commitish==='main' && assets.length===(delta?2:1),'Nieprawidłowa liczba plików w szkicu.')
    const record={version:info.version,size:assets.find(a=>a.name===info.name)?.size,sha256:expected,notes}
    if (delta) {
        record.deltas=[delta]
        checkAsset(assets,info.name+'.delta',delta)
    }
    checkRecord(info.platform,record)
    checkAsset(assets,info.name,record)
    return record
}

export async function collect(info,expected,notes) {
    const {tag,name}=info
    checkTag(tag)
    const staged=draft(tag)
    const {feed}=await currentFeed()
    const patch=name+'.upload'
    if (info.platform==='mac' && staged.assets.some(a=>a.name===patch)) {
        const [asset]=staged.assets
        requireValue(staged.assets.length===1 && !staged.prerelease && Number.isSafeInteger(asset.id) &&
            asset.size>0 && asset.size<=2_000_000_000 && feed.releases.mac,'Nieprawidłowy szkic różnicowy.')
        const previous=feed.releases.mac
        gh('release','download',tag,'--repo',repository,'--pattern',patch,'--output',patch)
        const digest=await fileInfo(patch)
        checkAsset(staged.assets,patch,digest)
        const base=await baseImage(previous,'.')
        await restoreMacUpload(base,patch,name,transport(previous,info.version,expected))
        const image=await inspect(info,name,expected)
        nextFeed(feed,'mac',{version:info.version,...image,notes})
        await withBundle(name,info.version,()=>{})
        const pending=draft(tag)
        requireValue(pending.id===staged.id && pending.assets.length===1 && pending.assets[0].id===asset.id,
            'Szkic zmienił się podczas odtwarzania DMG.')
        checkAsset(pending.assets,patch,digest)
        gh('release','upload',tag,name,'--repo',repository)
        const ready=draft(tag)
        requireValue(ready.id===staged.id && ready.assets.length===2 &&
            ready.assets.some(a=>a.name===patch && a.id===asset.id),'Zmieniono szkic DMG.')
        checkAsset(ready.assets,name,image)
        gh('api','repos/'+repository+'/releases/assets/'+asset.id,'--method','DELETE')
        candidate(info,expected,notes,draft(tag))
        console.log('Odtworzono DMG ze szkicu i sprawdzono SHA-256',expected)
        return
    }
    const record=candidate(info,expected,notes,staged)
    nextFeed(feed,info.platform,record)
    gh('release','download',tag,'--repo',repository,'--pattern',name,'--output',name)
    const artifact=await inspect(info,name,expected)
    requireValue(artifact.size===record.size,'Niepoprawny rozmiar pobranego pliku.')
}

// Read-only mounts exist only on the validation runner, without the signing key.
export async function withBundle(image,version,consume) {
    const dir=mkdtempSync(join(tmpdir(),'sonora-image-'))
    const run=(cmd,...args)=>execFileSync(cmd,args,{encoding:'utf8'}).trim()
    let mounted=false
    try {
        run('/usr/bin/hdiutil','attach','-readonly','-nobrowse','-noautoopen','-mountpoint',dir,image)
        mounted=true
        const app=join(dir,'Sonora.app')
        requireValue(lstatSync(app).isDirectory() && lstatSync(join(app,'Contents')).isDirectory(),'Brak aplikacji w obrazie.')
        const value=key=>run('/usr/libexec/PlistBuddy','-c','Print :'+key,join(app,'Contents/Info.plist'))
        requireValue(value('CFBundleIdentifier')==='pl.mederak.sonora' &&
            value('CFBundleShortVersionString')===version && value('CFBundleVersion')===version,
            'Nieprawidłowy identyfikator lub wersja w DMG.')
        run('/usr/bin/codesign','--verify','--deep','--strict',app)
        return await consume(app)
    } finally {
        if (mounted) run('/usr/bin/hdiutil','detach',dir)
        rmSync(dir,{recursive:true,force:true})
    }
}

async function prepareDelta(info,expected) {
    const {platform,version,name,tag}=info
    const current=await inspect(info,name,expected)
    const previous=(await currentFeed()).feed.releases[platform]
    const path=name+'.delta'
    const generate=async file=>{
        if (!previous) return
        const from=previous.version, old=target(platform,from)
        if (platform==='mac') await baseImage(previous,'.')
        else {
            gh('release','download',old.tag,'--repo',repository,'--pattern',old.name,'--output',old.name)
            const check=await fileInfo(old.name)
            requireValue(check.size===previous.size && check.sha256===previous.sha256,'Niezgodny instalator źródłowy.')
        }
        const create=base=>makeDelta(platform,from,version,base,file,path)
        return platform==='mac'?withBundle(old.name,from,create):create(old.name)
    }
    const delta=await (platform==='mac'?withBundle(name,version,generate):generate(name))
    if (!delta || delta.size>=current.size) return
    checkRecord(platform,{...current,version,notes:'Kontrola',deltas:[delta]})
    gh('release','upload',tag,path,'--repo',repository)
    checkAsset(draft(tag).assets,path,delta)
    appendFileSync(process.env.GITHUB_OUTPUT,'delta='+JSON.stringify(delta)+'\n')
}

async function publicResponse(address,signal) {
    let url=new URL(address)
    const hosts=['release-assets.githubusercontent.com','objects.githubusercontent.com','github-releases.githubusercontent.com']
    for (let hop=0;hop<5;hop++) {
        const release=url.hostname==='github.com' && (url.href===feedUrl || url.pathname.startsWith('/'+repository+'/releases/download/'))
        requireValue(url.protocol==='https:' && !url.port && !url.username && !url.password && !url.hash &&
            (release || hosts.includes(url.hostname)),'Niedozwolony adres pobierania.')
        const response=await fetch(url,{headers:{'Cache-Control':'no-cache','Accept-Encoding':'identity'},
            redirect:'manual',signal})
        if (response.status===200) return response
        await response.body?.cancel()
        const location=response.headers.get('location')
        if (!location || ![301,302,303,307,308].includes(response.status)) {
            throw Object.assign(Error('Pobieranie bez logowania nie powiodło się (HTTP '+response.status+').'),
                {status:response.status})
        }
        url=new URL(location,url)
    }
    throw Error('Zbyt wiele przekierowań pobierania.')
}

export async function download(url,maxSize,manifestOnly=false,timeout=manifestOnly?30_000:900_000) {
    // No GitHub token is sent on the public readback. Stream the installer even on small runners.
    const response=await publicResponse(url,AbortSignal.timeout(timeout))
    requireValue(!/^(text\/html|application\/xhtml)/i.test(response.headers.get('content-type')||''),
        'GitHub zwrócił stronę HTML zamiast pliku.')
    const hash=createHash('sha256'), chunks=[]
    let size=0
    for await (const chunk of response.body) {
        size+=chunk.length
        requireValue(size<=maxSize,'Odpowiedź GitHub jest za duża.')
        hash.update(chunk)
        if (manifestOnly) chunks.push(chunk)
    }
    return {size,sha256:hash.digest('hex'),text:manifestOnly ? Buffer.concat(chunks).toString('utf8') : undefined}
}

async function currentFeed() {
    // Even the first installer must extend the signed start-aktualizacji release.
    // Deleting Latest or losing access must not silently reset the other platforms.
    const latest=api('/releases/latest')
    const result=await download(feedUrl,32768,true)
    checkAsset(latest.assets,manifest,result)
    const feed=readFeed(result.text)
    for (const [platform,record] of Object.entries(feed.releases)) {
        const {tag,name}=target(platform,record.version)
        const previous=api('/releases/tags/'+tag)
        requireValue(!previous.draft && !previous.prerelease,'Wycofane wydanie '+tag+'.')
        checkAsset(previous.assets,name,record)
    }
    return {id:latest.id,digest:result.sha256,feed,tag:latest.tag_name,signed:result.text}
}

// Only retry reads. A valid previous list can still be cached at the exact URL used by clients.
async function waitForFeed(url,expected,previous,{now=Date.now,sleep=delay}={}) {
    const deadline=now()+300_000
    const label=url===feedUrl?'Latest':'adresu wydania'
    let reason
    for (let budget=deadline-now();budget>0;budget=deadline-now()) {
        let result
        try {
            result=await download(url,32768,true,Math.min(30_000,budget))
        } catch (error) {
            if (![404,408,429,500,502,503,504].includes(error.status) &&
                error.name!=='TimeoutError' && !(error instanceof TypeError && error.cause)) throw error
            reason=error.message
        }
        if (result) {
            readFeed(result.text)
            if (result.sha256===expected) return
            requireValue(result.sha256===previous,'Nieoczekiwana podpisana lista z '+label+'.')
            reason='GitHub nadal zwraca poprzednią listę.'
        }
        const remaining=deadline-now()
        if (remaining<=0) break
        console.log('Czekam na listę z '+label+'.',reason)
        await sleep(Math.min(10_000,remaining))
    }
    throw Error('Po 5 minutach nie potwierdzono listy z '+label+'. '+reason)
}

export async function verifyPublic(info,record,signed,previousDigest,clock) {
    const digest=sha256(signed)
    await waitForFeed(new URL(manifest,info.url).href,digest,undefined,clock)
    if (record.deltas) {
        const delta=record.deltas.at(-1)
        const patch=await download(info.url+'.delta',delta.size)
        requireValue(patch.size===delta.size && patch.sha256===delta.sha256,'Błędna publiczna aktualizacja różnicowa.')
    }
    const asset=await download(info.url,record.size)
    requireValue(asset.size===record.size && asset.sha256===record.sha256,'Publiczny instalator nie zgadza się z oryginałem.')
    console.log('Potwierdzono pliki wydania',info.tag,'Sprawdzam adres Latest używany przez aplikację.')
    await waitForFeed(feedUrl,digest,previousDigest,clock)
}

// Recheck the existing public release without a draft, signing key or write operation.
export async function checkLatest(latest,full) {
    if (!full) {
        const url='https://github.com/'+repository+'/releases/download/'+latest.tag+'/'+manifest
        return waitForFeed(url,latest.digest)
    }
    for (const [platform,record] of Object.entries(latest.feed.releases)) {
        const info=target(platform,record.version)
        if (info.tag!==latest.tag) continue
        await verifyPublic(info,record,latest.signed)
        console.log('Potwierdzono pobranie',info.tag,'i SHA-256 instalatora',record.sha256)
        if (record.deltas) console.log('SHA-256 paczki zmian',record.deltas.at(-1).sha256)
        return
    }
    throw Error('Brak instalatora dla tagu Latest w podpisanej liście.')
}

const github={
    currentFeed, signFeed, verifyPublic, draft, checkTag,
    upload(info,signed) {
        const dir=mkdtempSync(join(tmpdir(),'sonora-publish-'))
        try {
            const json=join(dir,manifest)
            writeFileSync(json,signed,{flag:'wx'})
            gh('release','upload',info.tag,json,'--repo',repository)
        } finally { rmSync(dir,{recursive:true,force:true}) }
    },
    publish(id,info,notes) {
        gh('api','repos/'+repository+'/releases/'+id,'--method','PATCH','-F','draft=false',
            '-f','name=Sonora '+info.version+' ('+info.platform+')','-f','body='+notes,
            '-f','tag_name='+info.tag,'-f','target_commitish=main','-F','prerelease=false','-f','make_latest=true','--silent')
        console.log('Wydanie opublikowane. Sprawdzam pobranie bez logowania.')
    }
}

// Validation on the first runner checked the installer against this same workflow input.
// The fresh signing runner uses GitHub metadata without opening the unpublished installer.
export async function publish(info,expected,notes,service=github,androidCode,delta) {
    service.checkTag(info.tag)
    const staged=service.draft(info.tag)
    const record=candidate(info,expected,notes,staged,delta)
    if (info.platform==='android') record.versionCode=Number(androidCode)
    const previous=await service.currentFeed()
    if (delta) {
        const old=previous.feed.releases[info.platform]
        requireValue(old?.version===delta.from,'Zmieniła się wersja źródłowa.')
        record.deltas=[...(old.deltas??[]).slice(-4),delta]
    }
    const updated=nextFeed(previous.feed,info.platform,record)
    const signed=service.signFeed(updated)
    service.upload(info,signed)
    const check=await service.currentFeed()
    requireValue(check.id===previous.id && check.digest===previous.digest,'W trakcie publikacji zmieniła się lista wersji.')
    service.checkTag(info.tag)
    const pending=service.draft(info.tag)
    requireValue(pending.id===staged.id && pending.draft && !pending.prerelease && pending.target_commitish==='main' &&
        pending.tag_name===info.tag && pending.assets.length===(delta?3:2),'Nieoczekiwana zawartość szkicu.')
    checkAsset(pending.assets,info.name,record)
    if (delta) checkAsset(pending.assets,info.name+'.delta',delta)
    checkAsset(pending.assets,manifest,{size:Buffer.byteLength(signed),sha256:sha256(signed)})
    service.publish(pending.id,info,notes)
    try {
        await service.verifyPublic(info,record,signed,previous.digest)
    } catch (error) {
        throw Error('Wydanie '+info.tag+' jest już publiczne. Nie ponawiaj publikacji. Błąd kontroli pobierania. '+error.message)
    }
}

// Exercise the transport on two already public images, with no draft or release credentials.
async function rehearseMac() {
    const current=readFeed((await download(feedUrl,32768,true)).text).releases.mac
    const from=current.deltas?.at(-1)?.from
    requireValue(from,'Do próby potrzeba poprzedniego wydania macOS.')
    const old=target('mac',from)
    const previous=readFeed((await download(new URL(manifest,old.url),32768,true)).text).releases.mac
    requireValue(previous.version===from,'Niezgodna lista poprzedniej wersji.')
    const dir=mkdtempSync(join(tmpdir(),'sonora-rehearse-'))
    try {
        const base=await baseImage(previous,dir)
        const image=await baseImage(current,dir)
        const patch=image+'.upload'
        const meta=transport(previous,current.version,current.sha256)
        const delta=await makeMacUpload(base,image,patch,meta)
        requireValue(delta.size<current.size,'Różnica nie zmniejsza transferu.')
        console.log('Próba DMG',from,current.version,'Bajty różnicy',delta.size,'Bajty DMG',current.size)
        const restored=join(dir,'restored.dmg')
        await restoreMacUpload(base,patch,restored,meta)
        await withBundle(restored,current.version,()=>{})
        console.log('Odtworzono DMG i sprawdzono podpis aplikacji oraz SHA-256',current.sha256)
    } finally { rmSync(dir,{recursive:true,force:true}) }
}

async function main() {
    const [action]=process.argv.slice(2)
    const {PLATFORM:platform,VERSION:version,EXPECTED_SHA256:expected,NOTES:notes}=process.env
    requireValue(process.env.GITHUB_REPOSITORY===repository && process.env.GITHUB_REF==='refs/heads/main' &&
        process.env.GITHUB_EVENT_NAME==='workflow_dispatch','Wymagane ręczne uruchomienie na gałęzi main.')
    if (action==='rehearse-mac') return rehearseMac()
    if (action==='check') {
        signingKey()
        console.log('Klucz listy pasuje do klucza publicznego. Nie podpisano ani nie opublikowano plików.')
        return
    }
    checkRepo()
    if (action==='preflight') {
        const refs=api('/git/matching-refs/tags/start-aktualizacji')
        requireValue(refs.some(r=>r.ref==='refs/tags/start-aktualizacji'),'Brak tagu startowego.')
        requireValue(releases().some(r=>r.tag_name==='start-aktualizacji' && !r.draft),'Brak wydania startowego.')
        await checkLatest(await currentFeed(),process.env.VERIFY_DOWNLOAD==='true')
        console.log('Repozytorium i tag startowy są dostępne. Podpisane listy z Latest i z wydania są zgodne.')
        return
    }
    const info={platform,version,...target(platform,version)}
    requireValue(/^[a-f0-9]{64}$/.test(expected),'Podaj SHA-256 z etapu przygotowania.')
    if (action==='delta') return prepareDelta(info,expected)
    if (action==='collect') return collect(info,expected,notes)
    requireValue(action==='publish','Wybierz check, collect lub publish.')
    await publish(info,expected,notes,github,process.env.ANDROID_CODE,
        process.env.DELTA?JSON.parse(process.env.DELTA):undefined)
    console.log('Pobranie i SHA-256 potwierdzone:',info.url)
}

if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
    main().catch(error=>{console.error(error.message);process.exitCode=1})
}
