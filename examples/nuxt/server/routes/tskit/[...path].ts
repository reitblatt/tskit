// /tskit/*: Coop's webhook (raw body), the JSON API of the @tskit/ui elements (as the session
// user), and their script bundle.
import { tskitHandler } from '@tskit/nuxt';

export default tskitHandler(() => useTrustSafety(), { getUser: (event) => currentUser(event) });
