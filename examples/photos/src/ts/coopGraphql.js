// [glue] Coop's configuration and moderator APIs are GraphQL-only and need a *user session*
// (the REST API key is rejected there). Used by the setup script and by the E2E tests acting as
// a moderator. A library would want an API-key-authenticated admin API instead.

export class CoopGraphql {
  constructor({ baseUrl, email, password }) {
    this.url = `${baseUrl}/api/v1/graphql`;
    this.email = email;
    this.password = password;
    this.cookie = null;
  }

  async login() {
    const res = await fetch(this.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query: `mutation($i: LoginInput!) { login(input: $i) { __typename } }`,
        variables: { i: { email: this.email, password: this.password } },
      }),
    });
    const body = await res.json();
    if (body.data?.login?.__typename !== 'LoginSuccessResponse') {
      throw new Error(`Coop login failed: ${JSON.stringify(body)}`);
    }
    this.cookie = res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  }

  async request(query, variables = {}) {
    if (!this.cookie) await this.login();
    const res = await fetch(this.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: this.cookie },
      body: JSON.stringify({ query, variables }),
    });
    const body = await res.json();
    if (body.errors?.length) {
      const err = new Error(`GraphQL error: ${body.errors.map((e) => e.message).join('; ')}`);
      err.graphqlErrors = body.errors;
      throw err;
    }
    return body.data;
  }
}
