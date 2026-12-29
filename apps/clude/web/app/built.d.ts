// What build.mjs hands to the app.

declare module '*.svg' {
  const content: string;
  export default content;
}

/** The plans, from plans.json. */
declare module 'offers' {
  const plans: {
    id: string;
    name: string;
    monthly_usd: number;
    /** How many times the chat of the free plan. */
    chat_times: number;
    /** The model a new chat starts with. */
    first_model: string;
    adds: number;
    searches: number;
    memories: number;
  }[];
  export default plans;
}
