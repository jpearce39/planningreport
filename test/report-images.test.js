import assert from 'node:assert/strict'
import test from 'node:test'
import { persistReportImages } from '../shared/report-images.js'

test('persists cover and uploaded map images as data URLs', async () => {
  const report = {
    coverImage: 'blob:cover',
    images: {
      satellite: 'blob:satellite',
      satelliteBoundary: 'data:image/svg+xml,test',
      zoning: 'blob:zoning',
      overlays: ['blob:overlay-one', 'https://example.com/overlay-two.png'],
    },
  }

  const persisted = await persistReportImages(report, async (source) =>
    source.startsWith('blob:')
      ? `data:image/png;base64,${source.replace('blob:', '')}`
      : source,
  )

  assert.equal(persisted.coverImage, 'data:image/png;base64,cover')
  assert.equal(persisted.images.satellite, 'data:image/png;base64,satellite')
  assert.equal(persisted.images.satelliteBoundary, 'data:image/svg+xml,test')
  assert.equal(persisted.images.zoning, 'data:image/png;base64,zoning')
  assert.deepEqual(persisted.images.overlays, [
    'data:image/png;base64,overlay-one',
    'https://example.com/overlay-two.png',
  ])
})
