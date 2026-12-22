import { measure } from './support/stall-repro';

measure({ name: 'interrupt-nocoop', query: '?nocoop=1', count: Number(process.env.N ?? 1500) });
