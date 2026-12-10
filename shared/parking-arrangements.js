export const parkingArrangementOptions = [
  'Single Garage',
  'Double Garage',
  'Single Garage + Tandem park',
  'Other',
]

export function normalizeParkingArrangement(arrangement) {
  const value = arrangement && typeof arrangement === 'object' ? arrangement : {}
  const kind = typeof value.arrangement === 'string' ? value.arrangement : ''

  if (parkingArrangementOptions.includes(kind)) {
    return { arrangement: kind, other: kind === 'Other' && typeof value.other === 'string' ? value.other : '' }
  }

  return {
    arrangement: 'Other',
    other: kind === 'Other' && typeof value.other === 'string' && value.other
      ? value.other
      : (typeof value.other === 'string' && value.other ? value.other : kind),
  }
}
