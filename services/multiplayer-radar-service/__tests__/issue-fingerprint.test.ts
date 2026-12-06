import { IIssue } from '@multiplayer/types'
import {
  FINGERPRINT_VERSION,
  getIssueFromSpan,
  getStackSignature,
  maskStacktrace,
  normalizeString,
} from '../src/libs/otlp.lib'
import { getFingerprintV1 } from '../src/libs/issue-fingerprint.v1'
import { buildErrorSpan, FIXTURES } from './helper/error-spans'

const issueOf = (name: keyof typeof FIXTURES) => getIssueFromSpan(buildErrorSpan(FIXTURES[name])) as IIssue

// Keys the v1 algorithm produced before v2 shipped. The re-key migration finds stored issues by
// them: if this test fails, issues stored by v1 reappear as new issues.
const GOLDEN_V1 = {
  serverException500: {
    title: 'Cannot read properties of undefined (reading \'accountId\')',
    titleHash: '09e85e964d9b03c395863c6c20fc0e11',
    componentHash: '8d82ef3aeb1d076d44f62b1b53cdd47f',
    hash: '7aa2d1862256f0d711aa7202b0854ee7',
  },
  serverValidation400: {
    title: '"body.clientId" is required',
    titleHash: '4a5268ac12265307fbf46e3ee8f1916d',
    componentHash: '04e4dcb1b29665462dc3d6c9dbf3b56c',
    hash: 'f4f80fbf964d5f3f37c84e65fbcc6370',
  },
  webChunkA: {
    title: 'structuredClone is not defined',
    titleHash: '9d8bcd51f296e23653df773d5d9852e6',
    componentHash: '62b9761066d2445d7ceaf5ae656d4206',
    hash: '70732d8f65fc0a7659239e5d73ab99d7',
  },
  webChunkB: {
    title: 'structuredClone is not defined',
    titleHash: '9d8bcd51f296e23653df773d5d9852e6',
    componentHash: '71788045819aae48ff40b5ce778394d1',
    hash: '66ff3e6f928ce2c104144a6e2d2f4828',
  },
  mongoDupKeyA: {
    title: 'E11000 duplicate key error collection: irc.filings index: {id} dup key: { accountId: "{mongoId}", trackingNumber: "QBEC-{numId}", source: "PUBLIC" }',
    titleHash: '5e16b9fcfecc2cdb81f437f46e5fbde4',
    componentHash: 'a2923d43e1924b10f3ae4675443da471',
    hash: 'fe974045452b04678ff748826a4179f6',
  },
  mongoDupKeyB: {
    title: 'E11000 duplicate key error collection: irc.filings index: {id} dup key: { accountId: "{mongoId}", trackingNumber: "GREY-G135177799", source: "PUBLIC" }',
    titleHash: '8ce3f268a07710f7eea5c94d9524111e',
    componentHash: 'ad94ecffe636049df5b4842590e12362',
    hash: 'f2076b46c407404c1071734a3ef068d0',
  },
  dnsTrailingDot: {
    title: 'getaddrinfo ENOTFOUND metadata.google.internal.',
    titleHash: '2c196d78c2e25bd234115c6b80f9b2c3',
    componentHash: '5aa15a8f290b760ae121c66344c30d66',
    hash: 'cb564804bdb69191f373f69694f2e707',
  },
  dnsNoDot: {
    title: 'getaddrinfo ENOTFOUND metadata.google.internal',
    titleHash: '830dbf30296ddc081261ad834e297b57',
    componentHash: 'd6527926063c915a90d5778d6c9c1e79',
    hash: 'a9a21b7498d81d854b590f364f61c076',
  },
  statusOnlyInternal: {
    title: 'connect ECONNREFUSED {ipV4}:{numId}',
    titleHash: 'c820072f89ac2f719f9bfaf5be7a6355',
    componentHash: '0a43333fd95c62a5ae3343b6edb59465',
    hash: 'e91e0d1fc709bf1769d4913be8b42349',
  },
}

describe('Issue fingerprint v1 (frozen)', () => {
  it.each(Object.keys(GOLDEN_V1))('reproduces the keys v1 stored for %s', (name) => {
    expect(getFingerprintV1(buildErrorSpan(FIXTURES[name]))).toEqual(GOLDEN_V1[name])
  })
})

describe('Issue fingerprint v2', () => {
  it('stamps the version on the issue and changes every component key, so stored issues get re-keyed', () => {
    for (const name of Object.keys(GOLDEN_V1)) {
      const issue = issueOf(name as keyof typeof FIXTURES)
      expect(issue.fingerprintVersion).toBe(FINGERPRINT_VERSION)
      expect(issue.componentHash).not.toBe(GOLDEN_V1[name].componentHash)
      expect(issue.hash).not.toBe(GOLDEN_V1[name].hash)
    }
  })

  it('keeps the title keys of messages whose normalization did not change', () => {
    for (const name of ['serverException500', 'serverValidation400', 'webChunkA', 'webChunkB', 'statusOnlyInternal']) {
      const issue = issueOf(name as keyof typeof FIXTURES)
      expect({ title: issue.title, titleHash: issue.titleHash })
        .toEqual({ title: GOLDEN_V1[name].title, titleHash: GOLDEN_V1[name].titleHash })
    }
  })

  it('groups one frontend error across deploys: content hashes of bundles are not part of the key', () => {
    expect(issueOf('webChunkA').componentHash).toBe(issueOf('webChunkB').componentHash)
    // Each release is still stored on its own
    expect(issueOf('webChunkA').hash).not.toBe(issueOf('webChunkB').hash)
  })

  it('groups duplicate key errors whatever the duplicated values', () => {
    const a = issueOf('mongoDupKeyA')
    const b = issueOf('mongoDupKeyB')

    expect(a.title).toBe('E11000 duplicate key error collection: irc.filings index: {id} dup key: {values}')
    expect(a.titleHash).toBe(b.titleHash)
    expect(a.componentHash).toBe(b.componentHash)
  })

  it('treats a fully qualified host name (trailing dot) as the same host', () => {
    const dot = issueOf('dnsTrailingDot')
    const noDot = issueOf('dnsNoDot')

    expect(dot.title).toBe('getaddrinfo ENOTFOUND metadata.google.internal')
    expect(dot.titleHash).toBe(noDot.titleHash)
    expect(dot.componentHash).toBe(noDot.componentHash)
  })

  it('stores the stack with its frame locations, query strings masked', () => {
    const { metadata } = issueOf('serverException500')

    expect(metadata.stacktrace).toContain('/srv/app/dist/services/filings.service.js:214:19')
    expect(maskStacktrace('Error: x\n    at f (https://app.example.com/a.js?token=abc:1:2)'))
      .toBe('Error: x\n    at f (https://app.example.com/a.js:1:2)')
  })

  it('masks values in the message lines of a stored stack', () => {
    expect(maskStacktrace('Error: user 65f1c2a9e4b0a1b2c3d4e5f6 not found\n    at f (/srv/a.js:1:2)'))
      .toBe(`${normalizeString('Error: user 65f1c2a9e4b0a1b2c3d4e5f6 not found')}\n    at f (/srv/a.js:1:2)`)
  })

  it('records the HTTP status of the span', () => {
    expect(issueOf('serverException500').metadata.httpStatusCode).toBe(500)
    expect(issueOf('serverValidation400').metadata.httpStatusCode).toBe(400)
    expect(issueOf('webChunkA').metadata.httpStatusCode).toBeUndefined()
  })

  it('does not fold the HTTP status into the keys', () => {
    const base = FIXTURES.serverException500
    const with503 = issueOf('serverException500')
    const other = getIssueFromSpan(buildErrorSpan({
      ...base,
      attributes: { ...base.attributes, 'http.response.status_code': 503 },
    })) as IIssue

    expect(other.componentHash).toBe(with503.componentHash)
    expect(other.hash).toBe(with503.hash)
  })
})

describe('Stack signature', () => {
  it('keys on the innermost in-app frames, not on line numbers or dependencies', () => {
    const stack = (line: number) => `TypeError: x
    at FilingsService.create (/srv/app/dist/services/filings.service.js:${line}:19)
    at async createFiling (/srv/app/dist/routes/filings/create.js:31:20)
    at Layer.handle [as handle_request] (/srv/app/node_modules/express/lib/router/layer.js:95:5)
    at processTicksAndRejections (node:internal/process/task_queues:105:5)`

    expect(getStackSignature(stack(214))).toBe(getStackSignature(stack(301)))
    expect(getStackSignature(stack(214))).toBe('FilingsService.create filings.service.js\ncreateFiling create.js')
  })

  it('drops minified function names of bundled frames, which change with every build', () => {
    const build = (hash: string, fn: string) => `Error: x
    at ${fn} (https://app.example.com/static/js/main.${hash}.js:2:1)`

    expect(getStackSignature(build('b2726c0a', 'Be'))).toBe(getStackSignature(build('37482f7e', 'Xq')))
  })

  it('reads Firefox and Safari frames', () => {
    expect(getStackSignature('onClick@https://app.example.com/static/js/main.b2726c0a.js:2:418102'))
      .toBe(getStackSignature('    at onClick (https://app.example.com/static/js/main.37482f7e.js:2:1)'))
  })

  it('strips content hashes of any bundler, digits or not, `-` inside or not', () => {
    const build = (file: string, fn: string) => `Error: x
    at ${fn} (https://app.example.com/assets/${file}:2:1)`
    const signature = getStackSignature(build('index-B3xY9z1a.js', 'Be'))

    expect(signature).toBe('index.js')
    // Vite and Rollup: base64url, often without a digit or with a `-`
    expect(getStackSignature(build('index-BXbRjFUm.js', 'ji'))).toBe(signature)
    expect(getStackSignature(build('index-Ab-9xYz1.js', 'qi'))).toBe(signature)
    // webpack: hex, digits only now and then
    expect(getStackSignature(build('index.12345678.js', 'Xq'))).toBe(signature)
    expect(getStackSignature(build('vendor-chunk-Cx9_aB1z.js', 'Be'))).toBe('vendor-chunk.js')
  })

  it('keeps file names whose last segment is a word or a date, and their function names', () => {
    expect(getStackSignature('    at handle (/srv/app/dist/user-services.js:1:1)')).toBe('handle user-services.js')
    expect(getStackSignature('    at up (/srv/app/migrations/migration-20240101.js:1:1)')).toBe('up migration-20240101.js')
    expect(getStackSignature('    at render (/srv/app/dist/auth-Provider.js:1:1)')).toBe('render auth-Provider.js')
  })

  it('reads JVM frames without their line numbers, skipping the platform\'s', () => {
    const stack = (line: number) => `java.lang.NullPointerException: x
\tat com.acme.orders.OrderService.place(OrderService.java:${line})
\tat com.acme.orders.OrderController.create(OrderController.kt:31)
\tat java.base/jdk.internal.reflect.DirectMethodHandleAccessor.invoke(DirectMethodHandleAccessor.java:103)
\tat java.base/java.lang.Thread.run(Native Method)`

    expect(getStackSignature(stack(42))).toBe(getStackSignature(stack(43)))
    expect(getStackSignature(stack(42)))
      .toBe('com.acme.orders.OrderService.place OrderService.java\ncom.acme.orders.OrderController.create OrderController.kt')
  })

  it('keeps one JVM issue across restarts: generated classes, proxies and module versions are masked', () => {
    const stack = (run: { lambda: string, cglib: string, proxy: number, accessor: number, jdk: string }) => [
      'java.lang.IllegalStateException: x',
      '\tat app//com.acme.orders.OrderService.lambda$place$0(OrderService.java:88)',
      `\tat app//com.acme.orders.OrderService$$Lambda$${run.lambda}.apply(Unknown Source)`,
      `\tat app//com.acme.orders.OrderService$$EnhancerBySpringCGLIB$$${run.cglib}.place(<generated>)`,
      `\tat jdk.proxy2/jdk.proxy2.$Proxy${run.proxy}.place(Unknown Source)`,
      `\tat jdk.internal.reflect.GeneratedMethodAccessor${run.accessor}.invoke(Unknown Source)`,
      `\tat java.base@${run.jdk}/java.lang.Thread.run(Thread.java:1583)`,
      '\tat org.springframework.aop.framework.ReflectiveMethodInvocation.proceed(ReflectiveMethodInvocation.java:186)',
    ].join('\n')
    const first = getStackSignature(stack({ lambda: '57/0x0000000800c4b440', cglib: '5f2c1a3b', proxy: 12, accessor: 42, jdk: '21.0.2' }))
    const second = getStackSignature(stack({ lambda: '61/0x0000000800d01a28', cglib: 'a91be0c4', proxy: 7, accessor: 3, jdk: '21.0.4' }))

    expect(first).toBe(second)
    // The JDK's proxy, reflection and thread frames and Spring's are dependencies, like node_modules
    expect(first).toBe([
      'com.acme.orders.OrderService.lambda$place$0 OrderService.java',
      'com.acme.orders.OrderService$$Lambda.apply',
      'com.acme.orders.OrderService$$EnhancerBySpringCGLIB.place',
    ].join('\n'))
  })

  it('masks the numbers of .NET async state machines and lambdas', () => {
    const frame = (n: number) => `   at Acme.Orders.OrderService.<PlaceAsync>d__${n}.MoveNext() in C:\\src\\OrderService.cs:line 42`

    expect(getStackSignature(frame(12))).toBe(getStackSignature(frame(14)))
    expect(getStackSignature(frame(12))).toBe('Acme.Orders.OrderService.<PlaceAsync>d.MoveNext OrderService.cs')
  })

  it('reads .NET frames without their line numbers', () => {
    const stack = (line: number) => `System.InvalidOperationException: x
   at Acme.Orders.OrderService.Place(Order order) in C:\\src\\Orders\\OrderService.cs:line ${line}
   at System.Threading.Tasks.Task.Execute()`

    expect(getStackSignature(stack(42))).toBe(getStackSignature(stack(50)))
    expect(getStackSignature(stack(42))).toBe('Acme.Orders.OrderService.Place OrderService.cs')
  })

  it('is empty when no frame parses, so the caller falls back to the sanitized stack', () => {
    expect(getStackSignature('just a message')).toBe('')
    expect(getStackSignature(undefined)).toBe('')
  })
})
