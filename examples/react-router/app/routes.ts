import { index, route, type RouteConfig } from '@react-router/dev/routes';

export default [
  index('routes/home.tsx'),
  route('healthz', 'routes/healthz.ts'),
  route('signup', 'routes/signup.tsx'),
  route('login', 'routes/login.tsx'),
  route('logout', 'routes/logout.ts'),
  route('posts', 'routes/posts.ts'),
  route('posts/:id', 'routes/post.tsx'),
  route('posts/:id/image', 'routes/post-image.ts'),
  route('posts/:id/edit', 'routes/post-edit.tsx'),
  route('posts/:id/delete', 'routes/post-delete.ts'),
  route('posts/:id/comments', 'routes/post-comments.ts'),
  route('comments/:id/delete', 'routes/comment-delete.ts'),
  route('users/:username', 'routes/profile.tsx'),
  route('me', 'routes/my-posts.tsx'),
  route('reports', 'routes/reports.tsx'),
  route('notifications', 'routes/notifications.tsx'),
  route('account', 'routes/account.tsx'),
  route('media/:file', 'routes/media.ts'),
  // tskit: Coop's webhook, the JSON API of the @tskit/ui elements, and their script bundle.
  route('tskit/webhook', 'routes/tskit.webhook.ts'),
  route('tskit/api/*', 'routes/tskit.api.ts'),
  route('tskit/ui/*', 'routes/tskit.ui.ts'),
  route('_debug/items/:entity/:id', 'routes/debug-item.ts'),
] satisfies RouteConfig;
