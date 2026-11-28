import test from "node:test"
import assert from "node:assert/strict"
import {spawn,spawnSync} from "node:child_process"
import {mkdtemp,rm} from "node:fs/promises"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {once} from "node:events"
import {setTimeout as sleep} from "node:timers/promises"

function pdf(){
  const content="BT /F1 18 Tf 70 700 Td (Photosynthesis converts light energy.) Tj ET"
  const objects=[
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Length "+content.length+" >>\nstream\n"+content+"\nendstream",
  ]
  let source="%PDF-1.4\n"
  const offsets=[]
  objects.forEach((object,i)=>{offsets.push(source.length);source+=(i+1)+" 0 obj\n"+object+"\nendobj\n"})
  const xref=source.length
  source+="xref\n0 6\n0000000000 65535 f \n"+offsets.map(offset=>String(offset).padStart(10,"0")+" 00000 n \n").join("")
  return source+"trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n"+xref+"\n%%EOF\n"
}
test("teacher grading, direct PDF, real OCR, evidence checks, and isolated publication", {timeout:35000}, async t=>{
  const directory=await mkdtemp(join(tmpdir(),"evalai-test-"))
  const env={...process.env,PORT:"0",HOST:"127.0.0.1",EVALAI_ADMIN_USERNAME:"admin",EVALAI_SECURE_COOKIE:"0",EVALAI_DATA_DIR:directory,OPENAI_API_KEY:"fixture"}
  const initial="Temporary-test-password!", password="Replaced-test-password!"
  const adminProcess=spawnSync(process.execPath,["product/server.mjs","create-admin"],{env,input:initial+"\n",encoding:"utf8"})
  assert.equal(adminProcess.status,0,adminProcess.stderr)
  let server, base
  async function start(key="fixture"){
    server=spawn(process.execPath,["--import","./product/provider.test-fixture.mjs","product/server.mjs"],{env:{...env,OPENAI_API_KEY:key},stdio:["ignore","pipe","inherit"]})
    const [line]=await once(server.stdout,"data")
    base="http://127.0.0.1:"+String(line).match(/listening on (\d+)/)[1]
    assert.equal((await fetch(base+"/healthz")).status,200)
  }
  async function stop(){
    if(server?.exitCode===null&&server.signalCode===null){const exit=once(server,"exit");server.kill();await exit}
  }
  t.after(async()=>{await stop();await rm(directory,{recursive:true,force:true})})
  await start()
  async function request(path,cookie,data){
    return fetch(base+"/api/"+path,{method:data===undefined?"GET":"POST",headers:{
      ...(cookie?{cookie}:{}),"x-evalai-request":"1",...(data instanceof FormData?{}:{"Content-Type":"application/json"}),
    },body:data===undefined||data instanceof FormData?data:JSON.stringify(data)})
  }
  async function call(path,cookie,data,status=200){
    const res=await request(path,cookie,data)
    const result=await res.json()
    assert.equal(res.status,status,JSON.stringify(result))
    return result
  }
  async function login(username,pw){
    const res=await request("login",null,{username,password:pw})
    assert.equal(res.status,200,await res.text())
    return res.headers.get("set-cookie").split(";")[0]
  }
  async function activate(name){
    const temporary=await login(name,initial)
    await call("sheets",temporary,undefined,403)
    await call("password",temporary,{current:initial,password})
    await call("session",temporary,undefined,401)
    return login(name,password)
  }
  async function wait(path,cookie,state){
    for(let i=0;i<70;i++){
      const {sheet}=await call(path,cookie)
      if(sheet.state===state)return sheet
      if(sheet.state==="blocked")assert.fail(sheet.error)
      await sleep(100)
    }
    assert.fail("Evaluation did not reach "+state)
  }
  const admin=await activate("admin")
  const ids={}
  for(const [name,role] of [["teacher","teacher"],["teacher2","teacher"],["student","student"],["student2","student"]]){
    ids[name]=(await call("accounts",admin,{username:name,name,role,password:initial},201)).id
  }
  const teacher=await activate("teacher"), teacher2=await activate("teacher2")
  const student=await activate("student"), student2=await activate("student2")
  const rubric="Q1 | 5 | Explains the conversion of light energy"
  const template=await call("rubrics",teacher,{title:"Science",rubric},201)
  await call("rubrics",teacher2,{id:template.id,title:"Other",rubric},404)
  function upload(mode){
    const data=new FormData()
    data.set("student",ids.student);data.set("title","Biology");data.set("rubric",rubric);data.set("mode",mode)
    data.set("file",new Blob([pdf()],{type:"application/pdf"}),"script.pdf")
    return data
  }
  const ocr="sheets/"+(await call("sheets",teacher,upload("ocr"),201)).id
  const extracted=await wait(ocr,teacher,"ready")
  assert.match(extracted.transcript,/Photosynthesis converts light energy\./)
  assert.equal(extracted.draft.marks[0].points,3)
  await call(ocr+"/transcript",teacher,{revision:extracted.revision,transcript:"No evidence"},202)
  const blocked=await wait(ocr,teacher,"blocked")
  assert.equal(blocked.draft,null)
  assert.equal(blocked.firstDraft.marks[0].points,3)

  const direct="sheets/"+(await call("sheets",teacher,upload("pdf"),201)).id
  const drafted=await wait(direct,teacher,"ready")
  assert.equal(drafted.transcript,null)
  assert.equal(drafted.draft.marks[0].page,1)
  await call(direct,teacher2,undefined,404)
  await call(direct,student,undefined,404)
  const approval={revision:drafted.revision,reviewed:true,marks:[{id:1,points:4,feedback:"Teacher checked the original."}]}
  await call(direct+"/approve",teacher,{...approval,marks:[{id:1,points:6,feedback:"Too high"}]},400)
  const concurrent=await Promise.all([1,2].map(()=>request(direct+"/approve",teacher,approval)))
  assert.deepEqual(concurrent.map(res=>res.status).sort(),[200,409])
  await call(direct,student,undefined,404)
  await call(direct+"/publish",teacher,{revision:drafted.revision+1})
  assert.equal((await call(direct,student)).sheet.final[0].points,4)
  await call(direct,student2,undefined,404)
  await call(direct+"/source",student,undefined,403)
  assert.equal(await (await request(direct+"/source",teacher)).text(),pdf())
  assert.ok((await call("audit",admin)).events.some(event=>event.action==="grade.published"))
  await stop();await start("")
  assert.equal((await call(direct,student)).sheet.final[0].points,4)
  const missing="sheets/"+(await call("sheets",teacher,upload("ocr"),201)).id
  const manual=await wait(missing,teacher,"blocked")
  assert.match(manual.error,/Configure OpenAI/)
  assert.match(manual.transcript,/Photosynthesis/)
  await call(missing+"/approve",teacher,{...approval,revision:manual.revision})
  await call("accounts/"+ids.student+"/access",admin,{active:false})
  await call("session",student,undefined,401)
})
