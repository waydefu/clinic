import { describe, expect, it } from 'vitest';

import { checkEndpoints } from './endpoints.mjs';

const MAIN = {
  path: 'apps/api/src/main.ts',
  content: "import { M } from './m.module.js';"
};
const MODULE = {
  path: 'apps/api/src/m.module.ts',
  content: "import { C } from './m.controller.js';"
};

function controller(body, params = '') {
  return {
    path: 'apps/api/src/m.controller.ts',
    content: `
import { Body, Controller, Get, Param, Post, Query } from '@nestjs/common';
import { ReqSchema, ResSchema, IdSchema } from '@beauessence/contracts';
import { admitResponse } from './response-contract.js';
import { pathParam } from './path-param.js';
@Controller('m')
export class C {
  @Post(':id')
  public async act(${params}) {
${body}
  }
}`
  };
}

const GOOD = controller(
  `    pathParam(IdSchema, id);
    return admitResponse(ResSchema, await this.s.run(ReqSchema.parse(body), ReqSchema.parse(q)));`,
  "@Param('id') id: string, @Body() body: unknown, @Query() q: unknown"
);
const run = (controllerFile, extra = {}) =>
  checkEndpoints({
    files: [MAIN, MODULE, controllerFile],
    inventory: { unrouted: [] },
    ...extra
  });
const rules = (result) => result.violations.map((v) => v.rule);

describe('checkEndpoints', () => {
  it('passes a fully checked endpoint', () => {
    const result = run(GOOD);
    expect(result.violations).toEqual([]);
    expect(result.endpoints).toBe(1);
  });

  it('accepts admitResponse through a private method of the same class', () => {
    const file = controller('    return this.reply(await this.s.run());');
    file.content = file.content.replace(
      /\n}$/,
      '\n  private reply(value: unknown) { return admitResponse(ResSchema, value); }\n}'
    );
    expect(run(file).violations).toEqual([]);
  });

  it('flags a returned value that skips admitResponse', () => {
    const result = run(controller('    return await this.s.run();'));
    expect(rules(result)).toEqual(['response']);
    expect(result.violations[0].at).toMatch(/m\.controller\.ts:\d+$/);
  });

  it('flags a query that skips a contracts schema', () => {
    const file = controller(
      '    return admitResponse(ResSchema, await this.s.run(q));',
      '@Query() q: unknown'
    );
    expect(rules(run(file))).toEqual(['query']);
  });

  it('flags a body that skips a contracts schema', () => {
    const file = controller(
      '    return admitResponse(ResSchema, await this.s.run(body));',
      '@Body() body: unknown'
    );
    expect(rules(run(file))).toEqual(['body']);
  });

  it('flags a path param that skips pathParam', () => {
    const file = controller(
      '    return admitResponse(ResSchema, await this.s.run(id));',
      "@Param('id') id: string"
    );
    expect(rules(run(file))).toEqual(['param']);
  });

  it('flags a controller that is neither routed nor inventoried', () => {
    const result = checkEndpoints({
      files: [MAIN, GOOD],
      inventory: { unrouted: [] }
    });
    expect(rules(result)).toEqual(['wiring']);
  });

  it('accepts an unrouted controller listed in the inventory', () => {
    const result = checkEndpoints({
      files: [MAIN, GOOD],
      inventory: { unrouted: ['src/m.controller.ts'] }
    });
    expect(result.violations).toEqual([]);
  });

  it('lets a listed exception cover exactly its violation', () => {
    const file = controller('    return await this.s.run();');
    const exception = {
      controller: file.path,
      method: 'act',
      rule: 'response',
      reason: 'raw download'
    };
    expect(run(file, { exceptions: [exception] }).violations).toEqual([]);
  });

  it('flags an exception that matches nothing', () => {
    const exception = {
      controller: GOOD.path,
      method: 'act',
      rule: 'response',
      reason: 'stale'
    };
    expect(rules(run(GOOD, { exceptions: [exception] }))).toEqual([
      'unused-exception'
    ]);
  });

  it('reports zero endpoints for empty input', () => {
    const result = checkEndpoints({ files: [], inventory: {} });
    expect(result.endpoints).toBe(0);
    expect(result.controllers).toBe(0);
  });
});
