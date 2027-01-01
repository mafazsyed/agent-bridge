import { execute } from './control.mjs'
try {
  let input = ''
  for await (const part of process.stdin.setEncoding('utf8')) {
    input += part
    if (input.length > 500000) throw new Error('Request too long.')
  }
  const {action,args} = JSON.parse(input)
  const data = await execute(action,args)
  console.log(JSON.stringify({data}))
} catch (error) {
  const details = error.issues?.map(i => i.path.join('.') + ' ' + i.message).join(', ')
  console.log(JSON.stringify({error:String(details || error.message || error).slice(0,800)}))
}
