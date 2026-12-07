// Records jobs instead of sending them to Redis; the test runs the processor on them.
export class Queue { constructor() { this.jobs = []; } async add(name, data, opts) { this.jobs.push({ name, data, opts }); return { id: String(this.jobs.length) }; } }
export class Worker {}
