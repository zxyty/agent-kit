/**
 * A whole agent: its own name, persona and one tool of its own, on top of everything the kit brings
 * (files, shell, web, skills, subagents, memory, MCP).
 *
 *   DEEPSEEK_API_KEY=… pnpm start "What time is it in Tokyo, and what is in this directory?"
 */
import { createKit, defineTool } from '@zxyty/agent-kit'

const clock = defineTool({
  name: 'world_clock',
  description: 'The current time in an IANA time zone.',
  parameters: {
    zone: { type: 'string', required: true, description: 'An IANA time zone, such as Asia/Tokyo.' },
  },
  output: {
    schema: { type: 'object', additionalProperties: false, properties: { zone: { type: 'string', required: true }, time: { type: 'string', required: true } } },
    render: (_args, value) => [{ type: 'text', text: `${value.zone}: ${value.time}` }],
  },
  async execute(args) {
    const zone = String(args.zone)
    return { zone, time: new Date().toLocaleString('en-GB', { timeZone: zone }) }
  },
})

const kit = await createKit({
  identity: { name: 'minimal-agent' },
  persona: 'You are minimal-agent, a small helper running on the {{model}} model. Answer briefly.',
  tools: [clock],
})
try {
  const session = await kit.session()
  session.on(event => {
    if (event.type === 'tool/call') console.error(`· ${event.data.name} ${String(event.data.arguments).slice(0, 80)}`)
  })
  const reply = await session.ask(process.argv[2] ?? 'What time is it in Tokyo?')
  console.log(reply.text)
  console.error(`(${reply.status}, ${reply.toolCalls} tool calls, ${reply.usage.input} tokens in, ${reply.usage.output} out)`)
} finally {
  await kit.close()
}
