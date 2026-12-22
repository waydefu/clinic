import { measure } from './support/stall-repro';

measure({ name: 'drain-e', drain: true, count: Number(process.env.N ?? 1000) });
