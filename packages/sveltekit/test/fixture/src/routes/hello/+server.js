export const GET = () => new Response('hello');
export const POST = async ({ request }) => new Response(await request.text());
