export async function persistReportImages(report, toDataUrl) {
  const sourceImages = report.images && typeof report.images === 'object' ? report.images : {}
  const images = {
    ...sourceImages,
    satellite: await toDataUrl(sourceImages.satellite || ''),
    satelliteBoundary: await toDataUrl(sourceImages.satelliteBoundary || ''),
    zoning: await toDataUrl(sourceImages.zoning || ''),
    overlays: await Promise.all((Array.isArray(sourceImages.overlays) ? sourceImages.overlays : []).map((source) => toDataUrl(source))),
  }

  return {
    ...report,
    coverImage: await toDataUrl(report.coverImage || ''),
    images,
  }
}
