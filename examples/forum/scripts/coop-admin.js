// Minimal client for Coop's GraphQL admin API (the one the review UI uses).
// Coop config (item types, actions, policies, queues, appeal settings, the
// webhook public key) is only reachable through GraphQL with a logged-in
// *user session*, not with the org API key. So we log in as the org admin and
// carry the session cookie ourselves.

export class CoopAdmin {
  constructor({ baseUrl, email, password }) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.email = email;
    this.password = password;
    this.cookie = null;
  }

  async login() {
    const res = await fetch(`${this.baseUrl}/api/v1/graphql`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query: `mutation Login($input: LoginInput!) {
          login(input: $input) { __typename ... on LoginSuccessResponse { user { id orgId } } }
        }`,
        variables: { input: { email: this.email, password: this.password } },
      }),
    });
    const json = await res.json();
    if (json.data?.login?.__typename !== 'LoginSuccessResponse') {
      throw new Error(`Coop login failed: ${JSON.stringify(json.data ?? json.errors)}`);
    }
    // express-session cookie; keep only name=value.
    const setCookies = res.headers.getSetCookie();
    this.cookie = setCookies.map((c) => c.split(';')[0]).join('; ');
    this.user = json.data.login.user;
    return this.user;
  }

  async gql(query, variables = {}) {
    if (!this.cookie) await this.login();
    const res = await fetch(`${this.baseUrl}/api/v1/graphql`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: this.cookie },
      body: JSON.stringify({ query, variables }),
    });
    const json = await res.json();
    if (json.errors?.length) {
      const msgs = json.errors.map((e) => e.message).join('; ');
      throw new Error(`Coop GraphQL error: ${msgs}`);
    }
    return json.data;
  }
}
