import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { journey, loadPlaywright } from '../bin/screen.mjs'

let pw = null
try {
	pw = loadPlaywright()
} catch {
	// No Playwright on this machine: the browser tests are skipped, and say so.
}

const page = (body) => `<!doctype html><html><head><meta name="viewport" content="width=device-width"></head><body>${body}</body></html>`
function app() {
	return http.createServer((req, res) => {
		res.setHeader('content-type', 'text/html')
		if (req.url === '/') return res.end(page('<h1>Notes</h1><a href="/new">New note</a><div style="width:2000px">wide</div>'))
		if (req.url === '/new') return res.end(page('<form method="post" action="/save"><label for="t">Title</label><input id="t" name="t"><label><input type="checkbox" name="p">Private</label><button>Save</button></form>'))
		if (req.url === '/save') {
			let body = ''
			req.on('data', (c) => (body += c))
			return req.on('end', () => res.end(page(`<p>Saved: ${new URLSearchParams(body).get('t')} ${new URLSearchParams(body).get('p') ? '(Private)' : ''}</p>`)))
		}
		res.statusCode = 500
		res.end(page('<p>Server error</p><script>console.error("boom")</script>'))
	})
}

test('a journey by visible text and labels shoots each state with text, status and sideways scrolling', { skip: !pw && 'no Playwright' }, async () => {
	const server = app().listen(0)
	const url = `http://127.0.0.1:${server.address().port}/`
	const out = fs.mkdtempSync(path.join(os.tmpdir(), 'screen-'))
	try {
		const r = await journey({ url, width: 375, out, pw, steps: [{ click: 'New note' }, { fill: { Title: 'Shopping' } }, { check: 'Private' }, { click: 'Save' }] })
		assert.equal(r.stoppedAt, null)
		assert.equal(r.shots[0].sidewaysScroll, true)
		assert.match(r.shots.at(-1).text, /Saved: Shopping \(Private\)/)
		assert.ok(fs.existsSync(r.shots.at(-1).file))
	} finally {
		server.close()
	}
})

test('a step a person could not do stops the journey with a screenshot; errors are reported', { skip: !pw && 'no Playwright' }, async () => {
	const server = app().listen(0)
	const url = `http://127.0.0.1:${server.address().port}/`
	const out = fs.mkdtempSync(path.join(os.tmpdir(), 'screen-'))
	try {
		const r = await journey({ url, width: 1440, out, pw, timeoutMs: 1500, steps: [{ click: 'Delete everything' }] })
		assert.equal(r.stoppedAt.step, 0)
		const broken = await journey({ url, width: 1440, out, pw, steps: [{ goto: '/missing' }] })
		assert.equal(broken.shots.at(-1).status, 500)
		assert.deepEqual(broken.shots.at(-1).consoleErrors.filter((e) => e.includes('boom')).length, 1)
	} finally {
		server.close()
	}
})
