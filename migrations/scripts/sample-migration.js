// Template for `npm run migrate:create <description>` (migrate-mongo never runs this file).
// It also keeps scripts/ in git: without the directory the runner fails and the API cannot start.
// Read migrations/README.md first: migrations run unattended on API startup.

module.exports = {
  async up(db, client) {
    // Use the raw driver (db.collection(...)), not @multiplayer/models: a migration must keep
    // doing the same thing when replayed later, after the models have changed.
    //
    // Must be safe to run twice: filter on the old shape, so a second run matches nothing.
    //   await db.collection('debug-sessions').updateMany(
    //     { starred: { $exists: true } },
    //     { $rename: { starred: 'starredItems' } },
    //   )
    //
    // Calling Stripe:
    //   if (!process.env.STRIPE_SECRET_KEY) return // Stripe disabled (self-hosted without billing)
    //   const stripe = new (require('stripe'))(process.env.STRIPE_SECRET_KEY, { maxNetworkRetries: 3 })
    //   for await (const workspace of db.collection('workspaces').find({ <not done yet> })) {
    //     await stripe.<resource>.<action>(params, { idempotencyKey: `<migration>:${workspace._id}` })
    //     await db.collection('workspaces').updateOne({ _id: workspace._id }, { $set: { <mark done> } })
    //   }
  },

  async down(db, client) {
    // External side effects (Stripe) cannot be rolled back here; document what down does not undo.
  },
}
