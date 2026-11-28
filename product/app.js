const screen=document.querySelector("#screen"), notice=document.querySelector("#notice")
const nav=document.querySelector("#nav"), profile=document.querySelector("#profile")
let session, currentPage, poll, locked=false, labelCount=0
const el=(tag,text,attributes={})=>{
  const node=document.createElement(tag)
  if(text!=null)node.textContent=text
  for(const [key,value] of Object.entries(attributes))if(value!==false&&value!=null)node.setAttribute(key,value===true?"":value)
  return node
}
function box(title,description,kind="card"){
  const node=el("section",null,{class:kind})
  node.append(el(kind==="hero"?"h1":"h2",title))
  if(description)node.append(el("p",description))
  return node
}
function button(title,fn,secondary=true){
  const b=el("button",title,{type:"button",class:secondary?"secondary":null})
  b.onclick=()=>void run(fn)
  return b
}
function label(title,node){
  const span=el("span",title,{id:"label-"+ ++labelCount})
  node.setAttribute("aria-labelledby",span.id)
  const parent=el("label")
  parent.append(span,node)
  return parent
}
function input(title,name,attributes={}){
  return label(title,el("input",null,{name,required:true,...attributes}))
}
function area(title,name,value="",attributes={}){
  const node=el("textarea",null,{name,rows:5,required:true,...attributes})
  node.value=value
  return label(title,node)
}
function select(title,name,choices,required=true){
  const node=el("select",null,{name,required})
  for(const [value,text] of choices)node.append(el("option",text,{value}))
  return label(title,node)
}
function form(controls,title,fn){
  const node=el("form")
  node.append(...controls,el("button",title,{type:"submit"}))
  node.onsubmit=event=>{
    event.preventDefault()
    const values=new FormData(node)
    void run(()=>fn(values))
  }
  return node
}
function message(text="",error=false){notice.textContent=text;notice.classList.toggle("error",error)}
async function run(fn){
  if(locked)return
  locked=true
  const buttons=[...document.querySelectorAll("button:enabled")]
  buttons.forEach(b=>{b.disabled=true})
  message("Working…")
  try{await fn();if(notice.textContent==="Working…")message()}
  catch(error){message(error.message,true)}
  finally{locked=false;buttons.forEach(b=>{b.disabled=false})}
}
async function api(path,data){
  const post=data!==undefined
  const response=await fetch("/api/"+path,post?{
    method:"POST",headers:{"x-evalai-request":"1",...(data instanceof FormData?{}:{"Content-Type":"application/json"})},
    body:data instanceof FormData?data:JSON.stringify(data),
  }:undefined)
  const result=await response.json()
  if(!response.ok){
    if(response.status===401&&session){session=null;shell();login()}
    throw Error(result.error)
  }
  return result
}
function shell(){
  nav.replaceChildren()
  profile.replaceChildren()
  nav.hidden=!session||Boolean(session.user.change)
  if(!session)return
  profile.append(el("span",session.user.name),button("Sign out",async()=>{await api("logout",{});session=null;shell();login()}))
  if(nav.hidden)return
  const links={teacher:[["sheets","Answer sheets"],["upload","New upload"],["rubrics","Rubric templates"]],student:[["sheets","Published grades"]],admin:[["accounts","Accounts"],["audit","Activity"]]}
  for(const [key,title] of [...links[session.user.role],["password","Change password"]]){
    const b=button(title,()=>navigate(key))
    if(key===currentPage)b.setAttribute("aria-current","page")
    nav.append(b)
  }
}
function show(...content){clearTimeout(poll);screen.replaceChildren(...content)}
function login(){
  const card=box("Sign in","Use the account provided by your institution.","card sign-in")
  card.append(form([input("Username","username",{autocomplete:"username"}),input("Password","password",{type:"password",autocomplete:"current-password"})],"Sign in",async values=>{
    await api("login",Object.fromEntries(values))
    session=await api("session")
    await home()
  }))
  show(card)
}
function password(){
  const card=box("Change password",session.user.change?"Replace your temporary password to open the workspace.":"This signs you out on all devices.")
  card.append(form([input("Current password","current",{type:"password",autocomplete:"current-password"}),input("New password","password",{type:"password",autocomplete:"new-password",minlength:14})],"Change password",async data=>{
    await api("password",Object.fromEntries(data));session=null;shell();login();message("Password changed. Sign in again.")
  }))
  show(card)
}
async function accounts(target){
  const {users}=await api("users")
  const editor=box(target?"Reset password for "+target.username:"Create an account")
  const fields=target?[]:[input("Name","name"),input("Username","username"),select("Role","role",[["teacher","Teacher"],["student","Student"]])]
  fields.push(input("Temporary password","password",{type:"password",minlength:14,autocomplete:"new-password"}))
  editor.append(form(fields,target?"Reset password":"Create account",async values=>{
    await api(target?"accounts/"+target.id+"/reset":"accounts",Object.fromEntries(values))
    await accounts();message(target?"Password reset. Share it through an approved channel.":"Account created.")
  }))
  const list=box("Account directory")
  for(const user of users){
    const row=el("div",null,{class:"row"})
    row.append(el("span",user.name+" · "+user.role+(user.active?"":" · Suspended")))
    if(user.role!=="admin")row.append(button("Reset",()=>accounts(user)),button(user.active?"Suspend":"Reactivate",async()=>{
      await api("accounts/"+user.id+"/access",{active:!user.active});await accounts()
    }))
    list.append(row)
  }
  const grid=el("div",null,{class:"grid"});grid.append(editor,list)
  show(box("Accounts","Manage teacher and student access.","hero"),grid)
}
async function audit(){
  const {events}=await api("audit")
  const list=box("Recent activity")
  if(!events.length)list.append(el("p","No activity yet."))
  for(const event of events){
    const row=el("div",null,{class:"row"})
    row.append(el("strong",event.action),el("span",event.username+" · Record "+event.target),el("time",new Date(event.created).toLocaleString()))
    list.append(row)
  }
  show(box("Audit activity",null,"hero"),list)
}
const rubricText=rows=>rows.map(row=>row.question+" | "+row.max+" | "+row.criterion).join("\n")
async function rubrics(template){
  const {rubrics:items}=await api("rubrics")
  const editor=box(template?"Edit template":"Create template","Use one line per criterion. Include the expected answer and partial-credit rules.")
  editor.append(form([input("Template name","title",{value:template?.title}),area("Marking criteria","rubric",template?rubricText(JSON.parse(template.rubric)):"",{placeholder:"Q1 | 5 | 2 marks for setup; 3 for the correct result"})],"Save template",async values=>{
    await api("rubrics",{...Object.fromEntries(values),id:template?.id});await rubrics()
  }))
  const list=box("Saved templates")
  if(!items.length)list.append(el("p","No saved templates yet."))
  for(const item of items){
    const row=el("div",null,{class:"row"})
    row.append(el("strong",item.title),button("Edit",()=>rubrics(item)),button("Archive",async()=>{await api("rubrics/"+item.id+"/archive",{});await rubrics()}))
    list.append(row)
  }
  const grid=el("div",null,{class:"grid"});grid.append(editor,list)
  show(box("Rubric templates","Reuse the marking scheme for multiple students.","hero"),grid)
}
async function upload(){
  const [{users},{rubrics:templates}]=await Promise.all([api("users"),api("rubrics")])
  const card=box("Upload an answer script","Use a PDF, PNG, or JPEG up to 8 MB. Direct PDF mode sends the original file and marking scheme to OpenAI. OCR mode sends only extracted text and the marking scheme for scoring.")
  if(!users.length)card.append(el("p","Ask an administrator to create a student account."))
  else{
    const template=select("Rubric template","template",[["","Choose a template"],...templates.map(x=>[x.id,x.title])],false)
    const criteria=area("Marking scheme","rubric","",{placeholder:"Q1 | 5 | 2 marks for setup; 3 for the correct result"})
    template.querySelector("select").onchange=event=>{
      const found=templates.find(item=>item.id===Number(event.target.value))
      if(found)criteria.querySelector("textarea").value=rubricText(JSON.parse(found.rubric))
    }
    card.append(form([
      input("Assessment title","title"),select("Student","student",users.map(x=>[x.id,x.name+" · "+x.username])),
      template,criteria,select("Grading method","mode",[["ocr","Extract text, then grade"],["pdf","Grade the original PDF directly"]]),
      input("Answer sheet","file",{type:"file",accept:".pdf,.png,.jpg,.jpeg"}),
    ],"Upload and evaluate",async values=>{const {id}=await api("sheets",values);await open(id)}))
  }
  show(box("New upload",session.ai?"Evaluation starts as soon as the upload completes.":"Local OCR is available. Configure OpenAI to enable automatic scoring.","hero"),card)
}
async function sheets(){
  const {sheets:items}=await api("sheets")
  const teacher=session.user.role==="teacher"
  const card=box(teacher?"Uploaded scripts":"Your graded assessments")
  if(!items.length)card.append(el("p",teacher?"No scripts uploaded yet.":"Your marks will appear after the teacher publishes them."))
  for(const item of items){
    const row=el("div",null,{class:"row"})
    row.append(el("strong",item.title),el("span",item.student_name),el("span",item.published?"Published":({queued:"Queued",running:"Evaluating",ready:"AI marks ready",blocked:"Needs attention",approved:"Approved"}[item.state]),{class:"badge"}),button("Open",()=>open(item.id)))
    card.append(row)
  }
  show(box(teacher?"Answer sheets":"Published grades",teacher?"Review scores and publish approved results.":null,"hero"),card)
}
async function open(id){const {sheet}=await api("sheets/"+id);renderSheet(sheet)}
function renderSheet(sheet){
  const teacher=session.user.role==="teacher"
  const sections=[box(sheet.title,sheet.published?"Published result":sheet.final?"Approved grade":"Teacher review","hero")]
  const send=async(action,data={})=>{
    const result=await api("sheets/"+sheet.id+"/"+action,{revision:sheet.revision,...data})
    renderSheet(result.sheet)
  }
  const source=()=>el("a","Open original script",{href:"/api/sheets/"+sheet.id+"/source",target:"_blank",rel:"noreferrer"})
  if(teacher&&["queued","running"].includes(sheet.state)){
    const progress=box("Automatic evaluation",sheet.state==="queued"?"Waiting for the grading worker.":sheet.mode==="pdf"&&!sheet.transcript?"Reading the original PDF and applying the marking scheme.":"Extracting answers and applying the marking scheme.")
    progress.append(source());show(...sections,progress)
    poll=setTimeout(async()=>{
      try{const {sheet:next}=await api("sheets/"+sheet.id);if(progress.isConnected)renderSheet(next)}
      catch(error){if(progress.isConnected){message(error.message,true);progress.append(button("Refresh",()=>open(sheet.id)))}}
    },1000)
    return
  }
  if(teacher){
    const review=box("Original script and transcript",sheet.error)
    review.append(source())
    if(!sheet.final){
      if(sheet.error)review.append(el("br"),button("Retry evaluation",()=>send("retry")))
      review.append(form([area("Reviewed transcript","transcript",sheet.transcript||"",{rows:6})],"Save transcript and re-evaluate",values=>send("transcript",{transcript:values.get("transcript")})))
    }else if(sheet.transcript)review.append(el("pre",sheet.transcript))
    sections.push(review)
  }
  if(sheet.final){
    const card=box("Marks and feedback")
    sheet.rubric.forEach((row,i)=>{
      const line=el("div",null,{class:"row"})
      line.append(el("strong",row.question+" · "+row.criterion),el("span",sheet.final[i].points+" / "+row.max),el("p",sheet.final[i].feedback))
      if(teacher&&sheet.firstDraft)line.append(el("span","First AI draft: "+sheet.firstDraft.marks[i].points+" / "+row.max))
      card.append(line)
    })
    card.append(el("h3","Total "+sheet.final.reduce((sum,row)=>sum+row.points,0)+" / "+sheet.rubric.reduce((sum,row)=>sum+row.max,0)))
    if(teacher&&!sheet.published)card.append(button("Publish to student",()=>send("publish"),false))
    sections.push(card)
  }else if(teacher&&(sheet.transcript||sheet.draft)){
    const grade=box("Review rubric marks",sheet.draft?.mode==="pdf"?"Check the model-supplied page references against the original PDF.":sheet.draft?.reviewRequired?"Check the answers flagged as uncertain before approving.":null)
    if(sheet.draft)grade.append(el("h3","AI suggested total "+sheet.draft.marks.reduce((sum,row)=>sum+row.points,0)+" / "+sheet.rubric.reduce((sum,row)=>sum+row.max,0)))
    const fields=sheet.rubric.map((row,i)=>{
      const item=sheet.draft?.marks[i], section=el("fieldset")
      section.append(el("legend",row.question+" · "+row.criterion))
      if(item?.status==="blank")section.append(el("p","No answer found."))
      if(item?.status==="uncertain")section.append(el("p","Needs a closer review."))
      if(item?.evidence)section.append(el("blockquote",(item.page?"PDF page "+item.page+" · ":"")+item.evidence))
      section.append(input("Points out of "+row.max,"p"+row.id,{type:"number",min:0,max:row.max,step:1,value:item?.points}),area("Feedback","f"+row.id,item?.feedback||"",{rows:2,maxlength:1500}))
      return section
    })
    const check=input("I reviewed the evidence and the marks.","reviewed",{type:"checkbox"});check.className="check"
    grade.append(form([...fields,check],"Approve final grade",values=>send("approve",{
      reviewed:true,marks:sheet.rubric.map(({id})=>({id,points:Number(values.get("p"+id)),feedback:values.get("f"+id)})),
    })))
    sections.push(grade)
  }
  show(...sections)
}
async function navigate(page){
  await ({accounts,audit,rubrics,upload,sheets,password}[page])()
  currentPage=page;shell()
}
async function home(){await navigate(session.user.change?"password":session.user.role==="admin"?"accounts":"sheets")}
void(async()=>{try{session=await api("session");await home()}catch(error){if(session)message(error.message,true);else login()}})()
