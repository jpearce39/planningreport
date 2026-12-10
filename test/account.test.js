import assert from 'node:assert/strict'
import test from 'node:test'
import { nameInitials } from '../shared/account.js'

test('profile initials use the first and last name', () => {
  assert.equal(nameInitials('Jack Pearce'), 'JP')
  assert.equal(nameInitials('Mary Jane Watson'), 'MW')
})

test('profile initials handle a single name and blank names', () => {
  assert.equal(nameInitials('Jack'), 'J')
  assert.equal(nameInitials('  '), '?')
})
