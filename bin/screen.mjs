#!/usr/bin/env node
// screen: use a web app through the screen, as a first-time user would.
//   screen --url <start url> --width <1440|375|px> --out <dir> [--steps <file.json | inline JSON>]
// Steps act only on what a person sees: visible text, button and link names, field labels.
//   {"click": "Sign in"}            a button, link or other element with that visible text
//   {"fill": {"Password": "x"}}     the field with that label (or placeholder)
//   {"check": "Private"}            tick the checkbox with that label ("uncheck" to clear)
//   {"select": {"Country": "Hungary"}}
//   {"press": "Enter"}
//   {"goto": "/notes/2"}            type an address (only what a person was given)
//   {"back": true}
//   {"shot": "name"}                screenshot + what the page shows
// The first and last states are always shot. A step that cannot be done is a finding: it stops
// the journey and is reported with a screenshot, never worked around.
// Output: one JSON report on stdout: per shot the png path, HTTP status, visible text, console
// errors and page errors, and whether the page scrolls sideways.
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

const HEIGHT = { 375: 812, 390: 844, 1440: 900 }
const TEXT_LIMIT = 4000

export function loadPlaywright(cwd = process.cwd(), env = process.env) {
	const bases = [path.join(cwd, 'package.json'), env.AGENT_KIT_PLAYWRIGHT_FROM, path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'package.json')].filter(Boolean)
	for (const base of bases) {
		const req = createRequire(base)
		for (const name of ['playwright', 'playwright-core', '@playwright/test']) {
			try {
				const pw = req(name)
				if (pw.chromium) return pw
			} catch {
				// Not installed where this base resolves; try the next.
			}
		}
	}
	throw new Error('no Playwright found: install playwright-core in the project or the kit (install.sh apply does)')
}

export function parseSteps(raw) {
	if (!raw) return []
	const text = fs.existsSync(raw) ? fs.readFileSync(raw, 'utf8') : raw
	const steps = JSON.parse(text)
	if (!Array.isArray(steps)) throw new Error('steps must be a JSON array')
	return steps
}

function byText(page, text) {
	return page
		.getByRole('button', { name: text, exact: false })
		.or(page.getByRole('link', { name: text, exact: false }))
		.or(page.getByRole('menuitem', { name: text, exact: false }))
		.or(page.getByRole('tab', { name: text, exact: false }))
		.or(page.getByText(text, { exact: false }))
		.first()
}

function field(page, label) {
	return page.getByLabel(label, { exact: false }).or(page.getByPlaceholder(label, { exact: false })).first()
}

export async function journey({ url, width, out, steps, pw = loadPlaywright(), timeoutMs = 10_000 }) {
	fs.mkdirSync(out, { recursive: true })
	const browser = await pw.chromium.launch({ headless: true })
	const report = { url, width, shots: [], stoppedAt: null }
	try {
		const ctx = await browser.newContext({ viewport: { width, height: HEIGHT[width] ?? 900 }, isMobile: width < 600, hasTouch: width < 600 })
		const page = await ctx.newPage()
		page.setDefaultTimeout(timeoutMs)
		let consoleErrors = []
		let pageErrors = []
		let status = null
		page.on('console', (m) => m.type() === 'error' && consoleErrors.push(m.text().slice(0, 300)))
		page.on('pageerror', (e) => pageErrors.push(String(e.message).slice(0, 300)))
		page.on('response', (r) => {
			if (r.request().isNavigationRequest() && r.frame() === page.mainFrame()) status = r.status()
		})
		let n = 0
		const shot = async (name) => {
			n += 1
			const file = path.join(out, `${String(n).padStart(2, '0')}-${width}-${String(name).replace(/[^\w-]+/g, '_').slice(0, 40)}.png`)
			await page.screenshot({ path: file, fullPage: true })
			const text = (await page.locator('body').innerText().catch(() => '')).replace(/\n{3,}/g, '\n\n').trim()
			const sideways = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1).catch(() => null)
			report.shots.push({ name, file, url: page.url(), status, text: text.slice(0, TEXT_LIMIT), textCut: text.length > TEXT_LIMIT, sidewaysScroll: sideways, consoleErrors, pageErrors })
			consoleErrors = []
			pageErrors = []
		}
		await page.goto(url, { waitUntil: 'networkidle' })
		await shot('start')
		for (const [i, s] of steps.entries()) {
			try {
				if (s.click) await byText(page, s.click).click()
				else if (s.fill) for (const [label, value] of Object.entries(s.fill)) await field(page, label).fill(String(value))
				else if (s.check) await page.getByLabel(s.check, { exact: false }).first().check()
				else if (s.uncheck) await page.getByLabel(s.uncheck, { exact: false }).first().uncheck()
				else if (s.select) for (const [label, value] of Object.entries(s.select)) await field(page, label).selectOption({ label: String(value) })
				else if (s.press) await page.keyboard.press(s.press)
				else if (s.goto) await page.goto(new URL(s.goto, url).href, { waitUntil: 'networkidle' })
				else if (s.back) await page.goBack({ waitUntil: 'networkidle' })
				else if (s.shot) {
					await page.waitForLoadState('networkidle').catch(() => {})
					await shot(s.shot)
					continue
				} else throw new Error(`unknown step ${JSON.stringify(s)}`)
				await page.waitForLoadState('networkidle').catch(() => {})
			} catch (err) {
				report.stoppedAt = { step: i, action: s, reason: String(err.message).split('\n')[0].slice(0, 300) }
				await shot(`stuck-step-${i}`)
				return report
			}
		}
		await shot('end')
		return report
	} finally {
		await browser.close()
	}
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url).pathname)) {
	const a = {}
	const argv = process.argv.slice(2)
	for (let i = 0; i < argv.length; i += 2) a[argv[i].replace(/^--/, '')] = argv[i + 1]
	if (!a.url || !a.width || !a.out) {
		console.log('usage: screen --url <start url> --width <1440|375> --out <dir> [--steps <file or JSON>]')
		process.exit(2)
	}
	journey({ url: a.url, width: Number(a.width), out: path.resolve(a.out), steps: parseSteps(a.steps) })
		.then((r) => {
			console.log(JSON.stringify(r, null, 2))
			process.exitCode = r.stoppedAt ? 3 : 0
		})
		.catch((err) => {
			console.log(JSON.stringify({ error: String(err.message).split('\n')[0] }))
			process.exitCode = 1
		})
}
