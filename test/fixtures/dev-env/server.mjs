// Fixture app server for the dev-env tests: `node server.mjs <mode>`, listening on $PORT.
//   healthy   answers 200 "<h1>hello NAME</h1>" (NAME from $APP_NAME)
//   fail500   answers 500 and logs the error, like an app whose loader throws
//   exits     prints a cause line and exits 1 after a short while
//   errorlog  logs an error line at startup, then answers 200
//   notfound  answers 404 to everything
import http from 'node:http'

const mode = process.argv[2]
const port = Number(process.env.PORT)

if (mode === 'exits') {
	setTimeout(() => {
		console.error('fatal: missing configuration FOO_SECRET, giving up')
		process.exit(1)
	}, 300)
} else {
	if (mode === 'errorlog') console.error("Error: Cannot find module '/app/build/server/index.js'")
	http
		.createServer((req, res) => {
			if (mode === 'fail500') {
				// The way React Router's dev server logs a loader error: an arrow prefix, then the stack.
				console.error(`ERROR routes${req.url} threw an error!`)
				console.error(" →  TypeError: Cannot read properties of undefined (reading 'title')")
				console.error('    at extendContext (file:///app/node_modules/react-router-devtools/dist/context.js:115:17)')
				console.error('    at loader (/app/app/routes/notes.tsx:12:3)')
				console.error('    at callRouteHandler (file:///app/node_modules/react-router/dist/chunk.mjs:533:16)')
				res.writeHead(500, { 'content-type': 'text/html' })
				res.end('<html><body><h1>Oops</h1><p>Something went wrong</p></body></html>')
				return
			}
			if (mode === 'notfound') {
				res.writeHead(404)
				res.end('nope')
				return
			}
			res.writeHead(200, { 'content-type': 'text/html' })
			res.end(`<html><body><h1>hello ${process.env.APP_NAME ?? ''}</h1></body></html>`)
		})
		.listen(port, () => console.log(`listening on ${port}`))
}
