/**
 * Paths of the widgets page (inside the addon's `/content/widgets/*` mount):
 *
 * - `/org/:orgId/content/widgets`: the list
 * - `/org/:orgId/content/widgets/new`: the list with the "New widget" dialog
 * - `/org/:orgId/content/widgets/:id`: the list with a widget's details drawer
 * - `/org/:orgId/content/widgets/:id/design`: the widget designer
 */
export type WidgetsRoute =
  | { kind: 'list' }
  | { kind: 'new' }
  | { kind: 'details'; id: number }
  | { kind: 'design'; id: number };

export function parseWidgetsRoute(pathname: string): WidgetsRoute {
  const match = pathname.match(
    /\/content\/widgets(?:\/([^/?#]+))?(?:\/([^/?#]+))?/
  );
  if (!match || !match[1]) return { kind: 'list' };
  if (match[1] === 'new' && !match[2]) return { kind: 'new' };
  if (!/^\d+$/.test(match[1])) return { kind: 'list' };
  const id = parseInt(match[1], 10);
  if (match[2] === 'design') return { kind: 'design', id };
  return match[2] ? { kind: 'list' } : { kind: 'details', id };
}

export function widgetsPath(orgId: string, route: WidgetsRoute): string {
  const base = `/org/${orgId}/content/widgets`;
  switch (route.kind) {
    case 'list':
      return base;
    case 'new':
      return `${base}/new`;
    case 'details':
      return `${base}/${route.id}`;
    case 'design':
      return `${base}/${route.id}/design`;
  }
}
