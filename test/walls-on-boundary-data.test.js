import assert from 'node:assert/strict'
import test from 'node:test'
import { buildWallsOnBoundaryData } from '../server/walls-on-boundary-data.js'

test('returns no wall rows and a zero count when none are present', () => {
  const data = buildWallsOnBoundaryData({
    none: true,
    count: '2',
    walls: [{ elevation: 'NORTH', boundaryLength: '10', achieved: '5', averageHeight: '6', maxHeight: '7' }],
  })

  assert.equal(data.none, true)
  assert.equal(data.count, '0')
  assert.deepEqual(data.walls, [])
})

test('preserves wall details and calculates allowable length', () => {
  const data = buildWallsOnBoundaryData({
    none: false,
    count: '',
    walls: [{ elevation: 'NORTH', boundaryLength: '20', achieved: '12', averageHeight: '6', maxHeight: '7' }],
  })

  assert.equal(data.count, '1')
  assert.equal(data.walls[0].allowable, 15)
  assert.equal(data.walls[0].elevation, 'NORTH')
})
