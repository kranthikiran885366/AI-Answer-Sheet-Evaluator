const fetchNetwork=globalThis.fetch
globalThis.fetch=async (url,options)=>{
  if(url!=="https://api.openai.com/v1/responses")return fetchNetwork(url,options)
  const request=JSON.parse(options.body)
  const [context,file]=request.input[0].content
  const {rubric,transcript}=JSON.parse(context.text)
  if(request.store!==false||!request.text.format.strict||rubric[0].question!=="Q1")return Response.json({}, {status:400})
  if(file&&(!file.file_data.startsWith("data:application/pdf;base64,")||transcript!==undefined||
    !Buffer.from(file.file_data.split(",")[1],"base64").includes("Photosynthesis")))return Response.json({}, {status:400})
  const items=[{id:1,points:3,feedback:"Describes the conversion of light energy.",status:"answered",evidence:"Photosynthesis converts light energy.",page:file?1:0}]
  return Response.json({status:"completed",model:"fixture",output:[{content:[{type:"output_text",text:JSON.stringify({marks:items})}]}]})
}
