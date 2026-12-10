export function buildWallsOnBoundaryData(wallsOnBoundary) {
  const wb = wallsOnBoundary || {}
  const none = Boolean(wb.none)
  const walls = Array.isArray(wb.walls) ? wb.walls : []

  return {
    none,
    count: none ? '0' : wb.count || String(walls.length),
    walls: none ? [] : walls.map((wall) => ({
      elevation: wall.elevation || '',
      boundaryLength: wall.boundaryLength || '',
      allowable: wall.boundaryLength ? +(10 + 0.25 * (Number(wall.boundaryLength) || 0)).toFixed(2) : '',
      achieved: wall.achieved || '',
      averageHeight: wall.averageHeight || '',
      maxHeight: wall.maxHeight || '',
    })),
  }
}
