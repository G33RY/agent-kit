import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { spawnSync } from 'node:child_process'
import { journey, loadPlaywright, writeReceipt, checkReceipts } from '../bin/screen.mjs'

const SCREEN = new URL('../bin/screen.mjs', import.meta.url).pathname
const runReceipts = (...args) => spawnSync(process.execPath, [SCREEN, 'receipts', ...args], { encoding: 'utf8' })
const receiptFor = (out, width, stoppedAt = null) =>
	writeReceipt(out, { url: 'http://127.0.0.1:1/', width, steps: [{ click: 'New note' }], stoppedAt, shots: [{ file: path.join(out, `01-${width}-start.png`) }] })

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

test('a journey leaves a receipt in its --out dir: width, url, steps done, completed or stopped, screenshots, time', () => {
	const out = fs.mkdtempSync(path.join(os.tmpdir(), 'screen-'))
	const done = receiptFor(out, 1440)
	const stopped = receiptFor(out, 375, { step: 0, action: { click: 'New note' }, reason: 'not visible' })
	const [a, b] = [done, stopped].map((f) => JSON.parse(fs.readFileSync(f, 'utf8')))
	assert.equal(path.dirname(done), out)
	assert.deepEqual({ width: a.width, url: a.url, stepsDone: a.stepsDone, stepsTotal: a.stepsTotal, completed: a.completed }, { width: 1440, url: 'http://127.0.0.1:1/', stepsDone: 1, stepsTotal: 1, completed: true })
	assert.deepEqual(a.screenshots, [path.join(out, '01-1440-start.png')])
	assert.ok(!Number.isNaN(Date.parse(a.at)))
	assert.deepEqual({ completed: b.completed, stepsDone: b.stepsDone, reason: b.stoppedAt.reason }, { completed: false, stepsDone: 0, reason: 'not visible' })
})

test('receipts pass only with a completed browser run at both 1440 and 375', () => {
	const out = fs.mkdtempSync(path.join(os.tmpdir(), 'screen-'))
	assert.deepEqual(checkReceipts(out).missing, [1440, 375])
	receiptFor(out, 1440)
	receiptFor(out, 375, { step: 0, action: { click: 'New note' }, reason: 'not visible' })
	const half = checkReceipts(out)
	assert.equal(half.ok, false)
	assert.deepEqual(half.missing, [375])
	assert.equal(half.receipts.length, 2)
	receiptFor(out, 375)
	assert.equal(checkReceipts(out).ok, true)
	assert.deepEqual(checkReceipts(out).missing, [])
})

test('screen receipts exits 1 naming the missing width, 0 when both widths completed; --json prints one object', () => {
	const out = fs.mkdtempSync(path.join(os.tmpdir(), 'screen-'))
	receiptFor(out, 1440)
	const missing = runReceipts('--out', out)
	assert.equal(missing.status, 1)
	assert.match(missing.stdout, /no completed browser run at 375/)
	assert.doesNotMatch(missing.stdout, /no completed browser run at 1440/)
	receiptFor(out, 375)
	const ok = runReceipts('--out', out, '--json')
	assert.equal(ok.status, 0)
	const report = JSON.parse(ok.stdout)
	assert.equal(report.ok, true)
	assert.deepEqual(report.missing, [])
	assert.equal(report.receipts.length, 2)
	assert.equal(runReceipts().status, 2)
})

test('a real journey writes its receipt', { skip: !pw && 'no Playwright' }, async () => {
	const server = app().listen(0)
	const url = `http://127.0.0.1:${server.address().port}/`
	const out = fs.mkdtempSync(path.join(os.tmpdir(), 'screen-'))
	try {
		const r = await journey({ url, width: 375, out, pw, steps: [{ click: 'New note' }] })
		const [receipt] = checkReceipts(out).receipts
		assert.deepEqual({ width: receipt.width, url: receipt.url, completed: receipt.completed, stepsDone: receipt.stepsDone }, { width: 375, url, completed: true, stepsDone: 1 })
		assert.deepEqual(receipt.screenshots, r.shots.map((s) => s.file))
	} finally {
		server.close()
	}
})
