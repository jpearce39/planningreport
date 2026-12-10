export const parkingArrangementOptions: readonly string[]
export function normalizeParkingArrangement(arrangement: { arrangement?: string; other?: string } | null | undefined): { arrangement: string; other: string }
