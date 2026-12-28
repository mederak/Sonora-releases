// Transport for the publisher only. The client .delta still describes Sonora.app.
import { execFileSync } from 'node:child_process'
import { createReadStream, createWriteStream, lstatSync, mkdtempSync, rmSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createGunzip, createGzip } from 'node:zlib'
import { payload, plan } from './delta.mjs'
import { fileInfo } from './update-feed.mjs'

const maxIndex=4*1024*1024, maxBytes=2_000_000_000
function requireMac(ok) {
    if (!ok) throw Error('Nieprawidłowa paczka do odtworzenia DMG lub niezgodna wersja źródłowa.')
}

async function usingTemp(run) {
    const dir=mkdtempSync(join(tmpdir(),'sonora-upload-'))
    try { return await run(dir) }
    finally { rmSync(dir,{recursive:true,force:true}) }
}

function convert(src,dest,format) {
    const options=format==='UDZO'?['-imagekey','zlib-level=7']:[]
    execFileSync('/usr/bin/hdiutil',['convert',src,'-format',format,...options,'-o',dest,'-quiet'])
}

async function read(handle,position,length) {
    const bytes=Buffer.alloc(length)
    for (let at=0;at<length;) {
        const {bytesRead}=await handle.read(bytes,at,length-at,position+at)
        requireMac(bytesRead>0)
        at+=bytesRead
    }
    return bytes
}

// hdiutil generates a new 16-byte segment ID in the 512-byte UDIF trailer on every conversion.
async function segmentID(image,id) {
    const file=await open(image,id?'r+':'r')
    try {
        const pos=(await file.stat()).size-512
        requireMac(pos>=0 && (await read(file,pos,4)).toString()==='koly')
        if (!id) return (await read(file,pos+64,16)).toString('hex')
        requireMac(typeof id==='string' && /^[a-f0-9]{32}$/.test(id))
        requireMac((await file.write(Buffer.from(id,'hex'),0,16,pos+64)).bytesWritten===16)
    } finally { await file.close() }
}

export async function packRaw(base,raw,patch,metadata) {
    const n=lstatSync(raw).size
    requireMac(n>0 && n<=maxBytes)
    const file=await plan(base,raw,n)
    const header=Buffer.from(JSON.stringify({format:'sonora-dmg-1',...metadata,file}))
    requireMac(header.length<=maxIndex)
    await pipeline(payload(header,[file],raw),createGzip(),createWriteStream(patch,{flags:'wx'}))
    return fileInfo(patch)
}

async function* bounded(chunks) {
    let count=0
    for await (const chunk of chunks) {
        count+=chunk.length
        requireMac(count<=maxBytes+maxIndex+4)
        yield chunk
    }
}

async function* rebuild(base,data,offset,file) {
    const size=(await base.stat()).size
    let written=0
    for (const op of file.ops) {
        requireMac(Array.isArray(op) && op.length===2)
        const [start,n]=op
        requireMac(Number.isSafeInteger(start) && Number.isSafeInteger(n) && n>0 && written+n<=file.n &&
            (start===-1 || (start>=0 && start+n<=size)))
        for (let i=0;i<n;i+=1024*1024) {
            yield await read(start===-1?data:base,(start===-1?offset:start)+i,Math.min(n-i,1024*1024))
        }
        if (start===-1) offset+=n
        written+=n
    }
    requireMac(written===file.n && offset===(await data.stat()).size)
}

export async function unpackRaw(base,patch,raw,expected) {
    return usingTemp(async dir=>{
        const path=join(dir,'payload')
        await pipeline(createReadStream(patch),createGunzip(),bounded,createWriteStream(path,{flags:'wx'}))
        const data=await open(path,'r')
        try {
            const len=(await read(data,0,4)).readUInt32BE()
            requireMac(len>0 && len<=maxIndex)
            const meta=JSON.parse((await read(data,4,len)).toString('utf8'))
            const {file}=meta
            requireMac(meta.format==='sonora-dmg-1' && Object.entries(expected).every(([k,v])=>meta[k]===v) &&
                Number.isSafeInteger(file?.n) && file.n>0 && file.n<=maxBytes && Array.isArray(file.ops))
            const old=await open(base,'r')
            try {
                await pipeline(rebuild(old,data,4+len,file),createWriteStream(raw,{flags:'wx'}))
            } finally { await old.close() }
            requireMac((await fileInfo(raw)).sha256===file.h)
            return meta.id
        } finally { await data.close() }
    })
}

export async function makeMacUpload(base,image,patch,metadata) {
    return usingTemp(async dir=>{
        const old=join(dir,'base.dmg'), raw=join(dir,'target.dmg')
        convert(base,old,'UDRW')
        convert(image,raw,'UDRW')
        return packRaw(old,raw,patch,{...metadata,id:await segmentID(image)})
    })
}

export async function restoreMacUpload(base,patch,image,metadata) {
    return usingTemp(async dir=>{
        const old=join(dir,'base.dmg'), raw=join(dir,'target.dmg')
        convert(base,old,'UDRW')
        const id=await unpackRaw(old,patch,raw,metadata)
        convert(raw,image,'UDZO')
        await segmentID(image,id)
        const actual=await fileInfo(image)
        if (actual.sha256!==metadata.sha256) throw Error('Odtworzony DMG ma inny SHA-256. Przerwano przed publikacją.')
        return actual
    })
}
