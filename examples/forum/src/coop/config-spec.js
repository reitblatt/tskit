// Declarative description of what the forum needs in Coop. The setup script
// provisions it; the app uses the keys (not Coop IDs) everywhere and resolves
// IDs from .data/coop.json at startup.

export const forumCoopConfig = {
  itemTypes: {
    // Coop creates a default USER item type per org; we reuse it so that
    // Coop features keyed on "the" user type (strikes, author lookups) work.
    user: {
      name: 'User',
      description: 'Forum member account',
      fields: [
        { name: 'username', type: 'STRING', required: true },
        { name: 'bio', type: 'STRING', required: false },
        { name: 'joinedAt', type: 'DATETIME', required: true },
        { name: 'suspended', type: 'BOOLEAN', required: false },
      ],
      fieldRoles: { displayName: 'username', createdAt: 'joinedAt' },
    },
    post: {
      name: 'Post',
      description: 'Top-level forum post',
      fields: [
        { name: 'title', type: 'STRING', required: true },
        { name: 'body', type: 'STRING', required: true },
        { name: 'author', type: 'RELATED_ITEM', required: true },
        { name: 'createdAt', type: 'DATETIME', required: true },
        { name: 'url', type: 'URL', required: false },
        { name: 'deleted', type: 'BOOLEAN', required: false },
      ],
      fieldRoles: { displayName: 'title', creatorId: 'author', createdAt: 'createdAt', isDeleted: 'deleted' },
    },
    comment: {
      name: 'Comment',
      description: 'Comment on a forum post',
      fields: [
        { name: 'body', type: 'STRING', required: true },
        { name: 'author', type: 'RELATED_ITEM', required: true },
        // The post a comment belongs to. Coop's `threadId` role must point at a
        // RELATED_ITEM; we point it at the Post item (Post is CONTENT, not
        // THREAD; Coop does not check the kind).
        { name: 'post', type: 'RELATED_ITEM', required: true },
        { name: 'createdAt', type: 'DATETIME', required: true },
        { name: 'url', type: 'URL', required: false },
        { name: 'deleted', type: 'BOOLEAN', required: false },
      ],
      fieldRoles: { creatorId: 'author', threadId: 'post', createdAt: 'createdAt', isDeleted: 'deleted' },
    },
  },

  // Report reasons shown to users map 1:1 to Coop policies.
  policies: [
    { key: 'spam', name: 'Spam', policyType: 'SPAM', policyText: 'No unsolicited advertising, scams or repetitive content.' },
    { key: 'harassment', name: 'Harassment', policyType: 'HARRASSMENT', policyText: 'No targeted abuse, threats or bullying of other members.' },
    { key: 'hate', name: 'Hate speech', policyType: 'HATE', policyText: 'No attacks on people based on protected characteristics.' },
    { key: 'other', name: 'Other', policyText: 'Anything else that breaks the community guidelines.' },
  ],

  // `effect` is the path segment of the webhook URL; the app maps it to code.
  actions: [
    { effect: 'remove-content', name: 'Remove content', description: 'Hide the post/comment from the forum', itemTypes: ['post', 'comment'] },
    { effect: 'suspend-user', name: 'Suspend user', description: 'Suspend the account (cannot post, comment or report)', itemTypes: ['user'] },
    { effect: 'warn-user', name: 'Warn user', description: 'Send the user an in-app warning', itemTypes: ['user', 'post', 'comment'] },
  ],

  // Proactive rules, evaluated by Coop on every item we submit via
  // POST /items/async. Keyword lists are deliberately tiny: this shows the
  // wiring, not a real classifier.
  rules: [
    {
      name: 'Auto-remove crypto giveaway scams',
      description: 'Known scam phrase in a post or comment body',
      itemTypes: ['post', 'comment'],
      field: 'body',
      keywords: ['free-crypto-giveaway'],
      action: 'remove-content',
      policy: 'spam',
    },
  ],

  queues: [
    { key: 'reports', name: 'Forum reports', description: 'User reports from the forum', isAppealsQueue: false },
    { key: 'appeals', name: 'Forum appeals', description: 'Appeals from forum users', isAppealsQueue: true },
  ],
};
