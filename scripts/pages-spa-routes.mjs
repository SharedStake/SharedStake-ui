import { copyFile, mkdir } from 'node:fs/promises'
import { createServer } from 'vite'

// Use Vite to load the same nested routes and Markdown frontmatter as the app.
const vite = await createServer({
  server: { middlewareMode: true, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true, include: [] },
})

try {
  const { default: router } = await vite.ssrLoadModule('/src/router/index.js')
  const { blogPosts } = await vite.ssrLoadModule('/src/components/Blog/data/index.js')
  const paths = new Set(router.getRoutes()
    .map(route => route.path)
    .filter(path => path !== '/' && !path.includes(':')))

  for (const { slug } of blogPosts) {
    paths.add(router.resolve({ name: 'BlogPost', params: { slug } }).path)
  }

  const index = 'dist/index.html'
  await copyFile(index, 'dist/404.html')
  for (const path of paths) {
    if (path.split('/').some(part => part === '.' || part === '..')) {
      throw new Error(`Invalid route: ${path}`)
    }
    await mkdir(`dist${path}`, { recursive: true })
    await copyFile(index, `dist${path}/index.html`)
  }
  console.log(`Copied index.html to 404.html and ${paths.size} routes including ${blogPosts.length} blog posts`)
} finally {
  await vite.close()
}
