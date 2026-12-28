// The same format represents one installer or the files in a signed Mac bundle.
// Each pair [offset, length] reads from the old file, or from the payload (-1).
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, lstatSync, readFileSync, readdirSync, readlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { createGzip } from 'node:zlib'
import { fileInfo, target } from './update-feed.mjs'

const sha=bytes=>createHash('sha256').update(bytes).digest('hex')

// Content-defined boundaries resynchronize after insertions in NSIS and ZIP.
async function chunks(file,visit) {
    const hash=createHash('sha256')
    let gear=0, pos=0, length=0, block=createHash('sha256')
    for await (const bytes of createReadStream(file,{highWaterMark:1024*1024})) {
        hash.update(bytes)
        let start=0
        for (let i=0;i<bytes.length;i++) {
            gear=(gear<<1)+Math.imul(bytes[i]+1,0x9e3779b9)|0
            length++
            if (length<16384 || ((gear&65535)!==0 && length<512*1024)) continue
            block.update(bytes.subarray(start,i+1))
            visit(block.digest('hex'),pos,length)
            pos+=length
            start=i+1
            length=0
            block=createHash('sha256')
        }
        block.update(bytes.subarray(start))
    }
    if (length) visit(block.digest('hex'),pos,length)
    return hash.digest('hex')
}

export async function plan(base,file,n) {
    if (n<16384) {
        const h=sha(readFileSync(file))
        return {n,h,ops:n?[[base && lstatSync(base).size===n && sha(readFileSync(base))===h?0:-1,n]]:[]}
    }
    const index=new Map(), ops=[]
    if (base) await chunks(base,(hash,pos)=>index.set(hash,pos))
    const h=await chunks(file,(hash,_,length)=>{
        const offset=index.get(hash)??-1, prev=ops.at(-1)
        if (prev && (prev[0]<0?-1:prev[0]+prev[1])===offset) prev[1]+=length
        else ops.push([offset,length])
    })
    return {n,h,ops}
}

async function inventory(base,folder,files,p='Contents') {
    const path=join(folder,p), stat=lstatSync(path)
    const old=base && join(base,p), prior=old && lstatSync(old,{throwIfNoEntry:false})
    if (stat.isDirectory()) {
        files.push({p,dir:true})
        for (const name of readdirSync(path).sort()) {
            await inventory(prior?.isDirectory()?base:null,folder,files,p+'/'+name)
        }
    } else if (stat.isSymbolicLink()) {
        const link=readlinkSync(path)
        if (link.startsWith('/') || !resolve(path,'..',link).startsWith(resolve(folder)+'/')) throw Error('Link poza aplikacją')
        files.push({p,link})
    } else if (stat.isFile()) {
        files.push({p,x:!!(stat.mode&0o111),...await plan(prior?.isFile()?old:null,path,stat.size)})
    } else throw Error('Nieobsługiwany typ pliku')
}

export async function* payload(header,files,folder) {
    const size=Buffer.alloc(4)
    size.writeUInt32BE(header.length)
    yield size
    yield header
    for (const {p,ops} of files) {
        let start=0
        for (const [offset,n] of ops??[]) {
            if (offset===-1) yield* createReadStream(p?join(folder,p):folder,{start,end:start+n-1})
            start+=n
        }
    }
}

export async function makeDelta(platform,from,version,base,file,out) {
    target(platform,from)
    target(platform,version)
    const files=[]
    if (platform==='mac') await inventory(base,file,files)
    else files.push(await plan(base,file,lstatSync(file).size))
    const header=Buffer.from(JSON.stringify({format:1,platform,from,version,files}))
    if (header.length>4194304) throw Error('Za duży indeks aktualizacji')
    await pipeline(payload(header,files,file),createGzip(),createWriteStream(out,{flags:'wx'}))
    return {from,version,...await fileInfo(out),expanded:files.reduce((sum,f)=>sum+(f.n??0),0),
        output:platform==='mac'?sha(header):files[0].h}
}

if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
    console.log(JSON.stringify(await makeDelta(...process.argv.slice(2))))
}
