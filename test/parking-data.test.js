import assert from 'node:assert/strict'
import test from 'node:test'
import { buildParkingData } from '../server/parking-data.js'
import { parkingArrangementOptions } from '../shared/parking-arrangements.js'

test('offers the requested parking arrangement choices', () => {
  assert.deepEqual(parkingArrangementOptions, [
    'Single Garage',
    'Double Garage',
    'Single Garage + Tandem park',
    'Other',
  ])
})

test('builds separate parking arrangements for each dwelling', () => {
  const result = buildParkingData({
    dwellings: '3',
    parkingArrangements: [
      { arrangement: 'Single Garage', other: '' },
      { arrangement: 'Single Garage + Tandem park', other: '' },
      { arrangement: 'Other', other: 'Car stacker system' },
    ],
  })

  assert.deepEqual(result.parkingArrangements, [
    { number: 'Dwelling 1', arrangement: 'Single Garage', other: '' },
    { number: 'Dwelling 2', arrangement: 'Single Garage + Tandem park', other: '' },
    { number: 'Dwelling 3', arrangement: 'Other', other: ' (Car stacker system)' },
  ])
  assert.equal(result.parking, 'Dwelling 1: Single Garage; Dwelling 2: Single Garage + Tandem park; Dwelling 3: Other (Car stacker system)')
})

test('migrates legacy parking values across the proposed dwellings', () => {
  const result = buildParkingData({ dwellings: '2', parking: 'Other', parkingOther: 'Car stacker system' })

  assert.equal(result.parkingArrangements.length, 2)
  assert.equal(result.parkingArrangements[0].arrangement, 'Other')
  assert.equal(result.parkingArrangements[0].other, ' (Car stacker system)')
  assert.equal(result.parkingArrangements[1].other, ' (Car stacker system)')
})

test('preserves older onsite parking values as custom Other descriptions', () => {
  const result = buildParkingData({
    dwellings: '2',
    parkingArrangements: [{ arrangement: 'Onsite parking', other: '' }, { arrangement: 'No onsite parking', other: '' }],
  })

  assert.deepEqual(result.parkingArrangements, [
    { number: 'Dwelling 1', arrangement: 'Other', other: ' (Onsite parking)' },
    { number: 'Dwelling 2', arrangement: 'Other', other: ' (No onsite parking)' },
  ])
})