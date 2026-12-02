// AI limits shared with client code (audit 3 EH-6). Plain constants only: client components may
// import this file, so it must never import a flow, the OpenAI SDK or server code.

/** Most names one batched categorization call accepts (QA-6). */
export const MAX_CATEGORIZE_BATCH = 40;
