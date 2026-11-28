import { createServer } from "node:http"
import { DatabaseSync } from "node:sqlite"
import { mkdirSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { resolve,join } from "node:path"
import { randomBytes,createHash,scrypt,timingSafeEqual } from "node:crypto"
import { promisify } from "node:util"
import { createInterface } from "node:readline/promises"
import { Fault, field, rubricRows, validateMarks, detect, extract, grade } from "./grading.mjs"

const directory=resolve(process.env.EVALAI_DATA_DIR||"data/evalai")
mkdirSync(directory,{recursive:true,mode:0o700})
const db=new DatabaseSync(join(directory,"evalai.sqlite"))
db.exec(`
  PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
  CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('admin','teacher','student')), hash TEXT NOT NULL, change INTEGER NOT NULL DEFAULT 1, active INTEGER NOT NULL DEFAULT 1);
  CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user INTEGER NOT NULL REFERENCES users(id), expires INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS limits(key TEXT PRIMARY KEY, start INTEGER NOT NULL, count INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS rubrics(id INTEGER PRIMARY KEY, teacher INTEGER NOT NULL REFERENCES users(id), title TEXT NOT NULL, rubric TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS sheets(id INTEGER PRIMARY KEY, teacher INTEGER NOT NULL REFERENCES users(id),
    student INTEGER NOT NULL REFERENCES users(id), title TEXT NOT NULL, rubric TEXT NOT NULL, source BLOB NOT NULL,
    mime TEXT NOT NULL, mode TEXT NOT NULL, transcript TEXT, draft TEXT, first_draft TEXT, final TEXT,
    published TEXT, revision INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL, claim TEXT, lease INTEGER, error TEXT);
  CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY, actor INTEGER NOT NULL REFERENCES users(id), action TEXT NOT NULL, target INTEGER NOT NULL, created TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS pending_sheets ON sheets(state,lease,id);
  CREATE INDEX IF NOT EXISTS teacher_sheets ON sheets(teacher,id);
  CREATE INDEX IF NOT EXISTS student_sheets ON sheets(student,id);
`)
const stmt=sql=>db.prepare(sql)
const timestamp=()=>new Date().toISOString()
const derive=promisify(scrypt)
const token=()=>randomBytes(32).toString("base64url")
const digest=value=>createHash("sha256").update(value).digest("hex")
const privateCookie=process.env.EVALAI_SECURE_COOKIE!=="0"
const sessionSeconds=8*60*60
const dummy="0".repeat(32)+":"+randomBytes(64).toString("hex")
function tx(fn){
  db.exec("BEGIN IMMEDIATE")
  try{const result=fn();db.exec("COMMIT");return result}
  catch(error){db.exec("ROLLBACK");throw error}
}
function audit(user,action,target){
  stmt("INSERT INTO audit(actor,action,target,created) VALUES(?,?,?,?)").run(user,action,target,timestamp())
}
function loginName(value){
  const name=field(value,64,"username").toLowerCase()
  if(!/^[a-z0-9_.-]{3,64}$/.test(name))throw new Fault(400,"Use 3–64 letters, digits, dots, underscores, or hyphens.")
  return name
}
async function hash(value){
  if(typeof value!=="string"||value.length<14||value.length>128)throw new Fault(400,"Use a password of 14–128 characters.")
  const salt=randomBytes(16).toString("hex")
  return salt+":"+(await derive(value,salt,64)).toString("hex")
}
async function matches(value,stored){
  if(typeof value!=="string"||value.length>128)return false
  const [salt,key]=stored.split(":")
  return timingSafeEqual(await derive(value,salt,64),Buffer.from(key,"hex"))
}
function cookie(value,age){
  return "evalai="+value+"; Path=/; HttpOnly; SameSite=Strict; Max-Age="+age+(privateCookie?"; Secure":"")
}
function limit(key,max){
  stmt("DELETE FROM limits WHERE start<?").run(Date.now()-900000)
  const row=stmt("INSERT INTO limits VALUES(?,?,1) ON CONFLICT(key) DO UPDATE SET count=count+1 RETURNING count").get(key,Date.now())
  if(row.count>max)throw new Fault(429,"Too many sign-in attempts. Try again in 15 minutes.")
}
function role(user,expected){if(user.role!==expected)throw new Fault(403,"This action is unavailable for your role.")}
function json(res,status,value,headers={}){
  res.writeHead(status,{"Content-Type":"application/json; charset=utf-8",...headers})
  res.end(JSON.stringify(value))
}
async function body(req,max){
  if(Number(req.headers["content-length"])>max){req.resume();throw new Fault(413,"Request is too large.")}
  const chunks=[]
  let size=0
  for await (const chunk of req.iterator({destroyOnReturn:false})){
    size+=chunk.length
    if(size>max){req.resume();throw new Fault(413,"Request is too large.")}
    chunks.push(chunk)
  }
  return Buffer.concat(chunks,size)
}
async function data(req){
  const bytes=await body(req,180000)
  try{
    const value=JSON.parse(bytes)
    if(!value||typeof value!=="object"||Array.isArray(value))throw Error()
    return value
  }catch{throw new Fault(400,"Invalid JSON data.")}
}
const details="id,teacher,student,title,rubric,mime,mode,transcript,draft,first_draft,final,published,revision,state,error"
function getSheet(id,user){
  const row=stmt("SELECT "+details+" FROM sheets WHERE id=?").get(id)
  if(!row||(user.role==="teacher"?row.teacher!==user.id:user.role!=="student"||row.student!==user.id||!row.published))throw new Fault(404,"Answer sheet not found.")
  return row
}
function view(row,user){
  const result={id:row.id,title:row.title,rubric:JSON.parse(row.rubric),final:JSON.parse(row.final),published:row.published}
  return user.role==="student"?result:{...result,mode:row.mode,transcript:row.transcript,draft:JSON.parse(row.draft),firstDraft:JSON.parse(row.first_draft),state:row.state,error:row.error,revision:row.revision}
}
function update(id,user,revision,action,change){
  return tx(()=>{
    if(getSheet(id,user).revision!==revision)throw new Fault(409,"The sheet changed. Reopen it and try again.")
    change()
    stmt("UPDATE sheets SET revision=revision+1 WHERE id=?").run(id)
    audit(user.id,action,id)
    return view(getSheet(id,user),user)
  })
}
let working=false
async function work(){
  if(working)return
  working=true
  try{
    const job=tx(()=>{
      const row=stmt("SELECT id,teacher,revision,mode,mime,rubric,transcript,source FROM sheets WHERE state='queued' OR (state='running' AND lease<?) ORDER BY id LIMIT 1").get(Date.now())
      if(!row)return null
      const claim=token()
      stmt("UPDATE sheets SET state='running',claim=?,lease=? WHERE id=?").run(claim,Date.now()+180000,row.id)
      return {...row,claim}
    })
    if(!job)return
    let transcript=job.transcript
    let draft=null
    let error=null
    try{
      const rubric=JSON.parse(job.rubric)
      if(job.mode==="pdf"&&!transcript)draft=await grade(rubric,{source:Buffer.from(job.source)})
      else{
        transcript ||= await extract(Buffer.from(job.source),job.mime)
        draft=await grade(rubric,{transcript})
      }
    }catch(failure){error=failure instanceof Fault?failure.message:"Automatic evaluation failed. Retry the job."}
    tx(()=>{
      const encoded=draft?JSON.stringify(draft):null
      const state=draft?"ready":"blocked"
      const result=stmt(`UPDATE sheets SET transcript=?,draft=?,first_draft=COALESCE(first_draft,?),state=?,error=?,claim=NULL,lease=NULL,revision=revision+1
        WHERE id=? AND revision=? AND claim=? AND final IS NULL`).run(transcript,encoded,encoded,state,error,job.id,job.revision,job.claim)
      if(result.changes)audit(job.teacher,"grading."+state,job.id)
    })
  }catch(error){console.error("Grading worker failed",error.code||error.name)}
  finally{working=false}
}

const assets=new Map([["/",["index.html","text/html"]],["/app.js",["app.js","text/javascript"]],["/style.css",["style.css","text/css"]]])
async function handler(req,res){
  res.setHeader("Cache-Control","no-store")
  res.setHeader("X-Content-Type-Options","nosniff")
  res.setHeader("Referrer-Policy","no-referrer")
  res.setHeader("Content-Security-Policy","default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
  if(privateCookie)res.setHeader("Strict-Transport-Security","max-age=31536000")
  try{
    const path=new URL(req.url,"http://localhost").pathname
    const {method}=req
    if(method==="GET"&&path==="/healthz"){stmt("SELECT 1").get();return json(res,200,{ok:true})}
    if(method==="GET"&&assets.has(path)){
      const [name,type]=assets.get(path)
      const file=await readFile(new URL("./"+name,import.meta.url))
      res.writeHead(200,{"Content-Type":type+"; charset=utf-8"});return res.end(file)
    }
    if(!path.startsWith("/api/"))throw new Fault(404,"Page not found.")
    if(method!=="GET"&&req.headers["x-evalai-request"]!=="1")throw new Fault(403,"Invalid request.")
    if(path==="/api/login"&&method==="POST"){
      const input=await data(req)
      const username=loginName(input.username)
      limit("ip:"+req.socket.remoteAddress,150);limit("user:"+username,15)
      const user=stmt("SELECT * FROM users WHERE username=?").get(username)
      if(!await matches(input.password,user?.hash||dummy)||!user?.active)throw new Fault(401,"Invalid credentials.")
      const value=token()
      tx(()=>{
        if(!stmt("SELECT id FROM users WHERE id=? AND hash=? AND active=1").get(user.id,user.hash))throw new Fault(401,"Credentials changed.")
        stmt("DELETE FROM sessions WHERE expires<=?").run(Date.now())
        stmt("INSERT INTO sessions VALUES(?,?,?)").run(digest(value),user.id,Date.now()+sessionSeconds*1000)
        stmt("DELETE FROM limits WHERE key=?").run("user:"+username)
      })
      return json(res,200,{ok:true},{"Set-Cookie":cookie(value,sessionSeconds)})
    }
    const value=/(?:^|;\s*)evalai=([A-Za-z0-9_-]{43})(?:;|$)/.exec(req.headers.cookie||"")?.[1]
    const user=value&&stmt("SELECT u.id,u.username,u.name,u.role,u.change,u.active FROM users u JOIN sessions s ON s.user=u.id WHERE s.token=? AND s.expires>? AND u.active=1").get(digest(value),Date.now())
    if(!user)throw new Fault(401,"Sign in to continue.")
    if(path==="/api/session"&&method==="GET")return json(res,200,{user,ai:Boolean(process.env.OPENAI_API_KEY)})
    if(path==="/api/logout"&&method==="POST"){
      stmt("DELETE FROM sessions WHERE token=?").run(digest(value))
      return json(res,200,{ok:true},{"Set-Cookie":cookie("",0)})
    }
    if(path==="/api/password"&&method==="POST"){
      const input=await data(req)
      const prior=stmt("SELECT hash FROM users WHERE id=?").get(user.id).hash
      if(!await matches(input.current,prior)||input.current===input.password)throw new Fault(400,"Enter the current password and choose a different one.")
      const next=await hash(input.password)
      tx(()=>{
        if(!stmt("UPDATE users SET hash=?,change=0 WHERE id=? AND hash=? AND active=1").run(next,user.id,prior).changes)throw new Fault(409,"Credentials changed.")
        stmt("DELETE FROM sessions WHERE user=?").run(user.id)
        audit(user.id,"password.changed",user.id)
      })
      return json(res,200,{ok:true},{"Set-Cookie":cookie("",0)})
    }
    if(user.change)throw new Fault(403,"Change the temporary password first.")
    if(path==="/api/users"&&method==="GET"){
      if(user.role==="admin")return json(res,200,{users:stmt("SELECT id,name,username,role,active FROM users ORDER BY username").all()})
      role(user,"teacher")
      return json(res,200,{users:stmt("SELECT id,name,username FROM users WHERE role='student' AND active=1 ORDER BY name").all()})
    }
    if(path==="/api/accounts"&&method==="POST"){
      role(user,"admin")
      const input=await data(req)
      if(!["teacher","student"].includes(input.role))throw new Fault(400,"Choose teacher or student.")
      const username=loginName(input.username), name=field(input.name,100,"name"), encoded=await hash(input.password)
      const id=tx(()=>{
        if(stmt("SELECT id FROM users WHERE username=?").get(username))throw new Fault(409,"Username already exists.")
        const {lastInsertRowid}=stmt("INSERT INTO users(username,name,role,hash) VALUES(?,?,?,?)").run(username,name,input.role,encoded)
        audit(user.id,"account.created",lastInsertRowid);return lastInsertRowid
      })
      return json(res,201,{id})
    }
    const account=/^\/api\/accounts\/(\d+)\/(access|reset)$/.exec(path)
    if(account&&method==="POST"){
      role(user,"admin")
      const [,key,action]=account, id=Number(key), input=await data(req)
      const encoded=action==="reset"?await hash(input.password):null
      if(action==="access"&&typeof input.active!=="boolean")throw new Fault(400,"Select the account status.")
      tx(()=>{
        if(!stmt("SELECT id FROM users WHERE id=? AND role!='admin'").get(id))throw new Fault(404,"Account not found.")
        if(encoded)stmt("UPDATE users SET hash=?,change=1 WHERE id=?").run(encoded,id)
        else stmt("UPDATE users SET active=? WHERE id=?").run(Number(input.active),id)
        stmt("DELETE FROM sessions WHERE user=?").run(id)
        audit(user.id,"account."+action,id)
      })
      return json(res,200,{ok:true})
    }
    if(path==="/api/audit"&&method==="GET"){
      role(user,"admin")
      return json(res,200,{events:stmt("SELECT a.id,u.username,a.action,a.target,a.created FROM audit a JOIN users u ON u.id=a.actor ORDER BY a.id DESC LIMIT 100").all()})
    }
    if(path==="/api/rubrics"){
      role(user,"teacher")
      if(method==="GET")return json(res,200,{rubrics:stmt("SELECT id,title,rubric FROM rubrics WHERE teacher=? AND archived=0 ORDER BY title").all(user.id)})
      if(method==="POST"){
        const input=await data(req)
        const title=field(input.title,100,"rubric name"), rubric=JSON.stringify(rubricRows(input.rubric))
        if(input.id!==undefined){
          if(!Number.isSafeInteger(input.id)||!stmt("UPDATE rubrics SET title=?,rubric=? WHERE id=? AND teacher=? AND archived=0").run(title,rubric,input.id,user.id).changes)throw new Fault(404,"Rubric not found.")
          return json(res,200,{id:input.id})
        }
        return json(res,201,{id:stmt("INSERT INTO rubrics(teacher,title,rubric) VALUES(?,?,?)").run(user.id,title,rubric).lastInsertRowid})
      }
    }
    const archived=/^\/api\/rubrics\/(\d+)\/archive$/.exec(path)
    if(archived&&method==="POST"){
      role(user,"teacher")
      if(!stmt("UPDATE rubrics SET archived=1 WHERE id=? AND teacher=? AND archived=0").run(+archived[1],user.id).changes)throw new Fault(404,"Rubric not found.")
      return json(res,200,{ok:true})
    }
    if(path==="/api/sheets"&&method==="GET"){
      if(user.role==="teacher")return json(res,200,{sheets:stmt(`SELECT s.id,s.title,s.state,s.published,s.final IS NOT NULL AS approved,u.name AS student_name
        FROM sheets s JOIN users u ON s.student=u.id WHERE s.teacher=? ORDER BY s.id DESC`).all(user.id)})
      role(user,"student")
      return json(res,200,{sheets:stmt("SELECT id,title,published FROM sheets WHERE student=? AND published IS NOT NULL ORDER BY id DESC").all(user.id)})
    }
    if(path==="/api/sheets"&&method==="POST"){
      role(user,"teacher")
      const bytes=await body(req,8*1024*1024+65536)
      let form
      try{form=await new Request("http://localhost",{method:"POST",headers:{"Content-Type":req.headers["content-type"]||""},body:bytes}).formData()}
      catch{throw new Fault(400,"Invalid upload form.")}
      const file=form.get("file")
      if(!(file instanceof File)||!file.size||file.size>8*1024*1024)throw new Fault(400,"Upload a file up to 8 MB.")
      const title=field(form.get("title"),150,"title"), rubric=JSON.stringify(rubricRows(form.get("rubric")))
      const source=Buffer.from(await file.arrayBuffer()), mime=detect(source), student=Number(form.get("student"))
      const mode=form.get("mode")??"ocr"
      if(!["ocr","pdf"].includes(mode)||(mode==="pdf"&&mime!=="application/pdf"))throw new Fault(400,"Direct grading requires a PDF.")
      const id=tx(()=>{
        if(!Number.isSafeInteger(student)||!stmt("SELECT id FROM users WHERE id=? AND role='student' AND active=1").get(student))throw new Fault(400,"Select an active student.")
        const {lastInsertRowid}=stmt("INSERT INTO sheets(teacher,student,title,rubric,source,mime,mode,state) VALUES(?,?,?,?,?,?,?,'queued')").run(user.id,student,title,rubric,source,mime,mode)
        audit(user.id,"script.uploaded",lastInsertRowid);return lastInsertRowid
      })
      return json(res,201,{id})
    }
    const match=/^\/api\/sheets\/(\d+)(?:\/(source|retry|transcript|approve|publish))?$/.exec(path)
    if(!match)throw new Fault(404,"Page not found.")
    const id=+match[1], action=match[2], sheet=getSheet(id,user)
    if(method==="GET"&&!action)return json(res,200,{sheet:view(sheet,user)})
    role(user,"teacher")
    if(method==="GET"&&action==="source"){
      const {source}=stmt("SELECT source FROM sheets WHERE id=?").get(id)
      res.writeHead(200,{"Content-Type":sheet.mime,"Content-Disposition":sheet.mime==="application/pdf"?'attachment; filename="answer-sheet.pdf"':"inline"})
      return res.end(Buffer.from(source))
    }
    if(method!=="POST")throw new Fault(405,"Method unavailable.")
    const input=await data(req)
    if(action==="publish"&&sheet.final&&!sheet.published){
      const result=update(id,user,input.revision,"grade.published",()=>stmt("UPDATE sheets SET published=? WHERE id=?").run(timestamp(),id))
      return json(res,200,{sheet:result})
    }
    if(sheet.final)throw new Fault(409,"The grade is already approved.")
    if(action==="retry"||action==="transcript"){
      if(["queued","running"].includes(sheet.state))throw new Fault(409,"Evaluation is already running.")
      const transcript=action==="transcript"?field(input.transcript,32000,"transcript"):sheet.transcript
      const state=action==="transcript"&&!process.env.OPENAI_API_KEY?"blocked":"queued"
      const error=state==="blocked"?"Automatic scoring requires OpenAI. You can grade manually.":null
      const result=update(id,user,input.revision,"grading."+action,()=>stmt("UPDATE sheets SET transcript=?,draft=NULL,state=?,error=?,claim=NULL,lease=NULL WHERE id=?").run(transcript,state,error,id))
      return json(res,202,{sheet:result})
    }
    if(action==="approve"&&input.reviewed===true&&(sheet.transcript||sheet.draft)){
      const final=JSON.stringify(validateMarks(input.marks,JSON.parse(sheet.rubric)))
      const result=update(id,user,input.revision,"grade.approved",()=>stmt("UPDATE sheets SET final=?,state='approved',claim=NULL,lease=NULL,error=NULL WHERE id=?").run(final,id))
      return json(res,200,{sheet:result})
    }
    throw new Fault(400,"Review the answer evidence and confirm the marks.")
  }catch(error){
    if(!(error instanceof Fault))console.error("Request failed",error.code||error.name)
    if(!res.headersSent)json(res,error instanceof Fault?error.status:500,{error:error instanceof Fault?error.message:"Request failed."})
    else res.end()
  }
}
if(process.argv[2]==="create-admin"){
  const name=loginName(process.env.EVALAI_ADMIN_USERNAME)
  if(stmt("SELECT id FROM users WHERE username=?").get(name))throw Error("That account already exists.")
  const input=createInterface({input:process.stdin,terminal:false})
  let password
  for await(const line of input){password=line;break}
  stmt("INSERT INTO users(username,name,role,hash) VALUES(?,?,'admin',?)").run(name,"Administrator",await hash(password))
  console.log("Administrator provisioned.")
}else{
  setInterval(()=>void work(),400).unref()
  const server=createServer({requestTimeout:60000},handler)
  server.listen(Number(process.env.PORT||5000),process.env.HOST||"127.0.0.1",()=>console.log("EvalAI Pro listening on "+server.address().port))
}
