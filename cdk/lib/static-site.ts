// A copy of vettid.org lib/constructs/static-site.ts, kept in step with it
// apart from the props marked "member-service addition".
// upstream: 7f74cdea6ab1ab66187e222f45df1fddac73e87a
// (.github/workflows/upstream.yml fails when vettid.org's file has commits
// after this one: port them here, then move the line.)
import * as cdk from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as route53targets from 'aws-cdk-lib/aws-route53-targets';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import { Construct } from 'constructs';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

export interface StaticSiteProps {
  /** Fully-qualified host, e.g. account.vettid.org. */
  readonly hostName: string;
  readonly hostedZone: route53.IHostedZone;
  /** Local directory with the site's files, relative to the repo root (e.g. 'sites/account'). */
  readonly sourceDir: string;
  /**
   * Runtime config written to /config.json at deploy time. Values may be
   * CDK tokens (pool IDs, client IDs); they are resolved during deployment,
   * so there is no placeholder/sed step.
   */
  readonly runtimeConfig?: Record<string, unknown>;
  /**
   * Same-origin API: requests to /api/* are forwarded to this host (an
   * execute-api domain). Keeping the API same-origin means no CORS and lets
   * auth cookies be host-only + SameSite=Strict.
   */
  readonly apiOriginDomain?: string;
  /** Extra headers CloudFront adds to /api/* origin requests (e.g. an origin-verify secret). */
  readonly apiOriginHeaders?: Record<string, string>;
  /**
   * The viewer headers forwarded to the API, replacing the standard set
   * (Content-Type, X-VettID-CSRF, X-VettID-App, CloudFront-Viewer-Address),
   * e.g. `['Content-Type', 'Accept']` for an API that needs neither the
   * apps' headers nor the viewer's address. Default: the standard set.
   */
  readonly apiForwardHeaders?: string[];
  /**
   * CloudFront standard access logs (with viewer addresses) in a private
   * per-site bucket, 90 days. Default true; false for a site that promises
   * to keep no addresses (no log bucket is created).
   */
  readonly accessLogs?: boolean;
  /**
   * Path prefixes served by one page, e.g. `{ '/s/': '/s/index.html' }`:
   * every request under the prefix gets that page (a client-side route
   * such as /s/<id>). Default: none.
   */
  readonly pageRoutes?: Record<string, string>;
  /**
   * More file patterns that revalidate on every visit, like the HTML. For a
   * site whose scripts and styles keep their names between versions, so a
   * browser never runs last week's script against today's service.
   */
  readonly revalidate?: string[];
  /**
   * Page routes with a JSON twin, e.g. `{ '/s/': '/api/s/' }`: a request
   * under the prefix whose Accept does not contain text/html (agents and
   * curl: application/json, a wildcard, or no Accept; browser navigations
   * always send text/html) gets a 307 to the same rest of the path under
   * the target (/s/<id> -> /api/s/<id>), so an agent can fetch the page's
   * address. The rest must be one path segment of [A-Za-z0-9_-]. The
   * redirect runs before the cookie gate, so a site may not have both
   * (refused). Default: none.
   */
  readonly jsonRoutes?: Record<string, string>;
  /** Extra CSP connect-src sources beyond 'self' (e.g. a Cognito or API host). */
  readonly connectSrc?: string[];
  /** ARN of a CLOUDFRONT-scope WAF web ACL (us-east-1). */
  readonly webAclArn?: string;
  /**
   * TLS 1.3 only at the viewer (CloudFront `TLS_V1_3_2025`), so no client
   * falls back to TLS 1.2, which has no hybrid post-quantum key exchange
   * (owner decision a, 2026-11-05; docs/PQC-MIGRATION.md). Default: TLS 1.2+.
   */
  readonly tls13Only?: boolean;
  /**
   * Branded 404 page (path inside sourceDir, e.g. '404.html'). Requests for
   * files the site doesn't contain get this page with a real 404 status,
   * answered by the viewer-request function from a file list built at synth.
   * (CloudFront's distribution-wide error pages would also rewrite the API's
   * JSON errors, so they aren't used.)
   */
  readonly notFoundPage?: string;
  /**
   * Edge gate: requests under `pathPrefix` without `cookie` are redirected
   * (302) to `redirectTo`, except those under one of `except` (pages that
   * answer a signed-out visitor themselves). UX only — the API enforces the
   * real session.
   */
  readonly requireCookie?: { pathPrefix: string; cookie: string; redirectTo: string; except?: string[] };
  /**
   * JSON documents published under /.well-known/ (RFC 8615), by file name,
   * e.g. `{ 'assetlinks.json': [...] }`. Generated here rather than kept in
   * sourceDir, whose dot-directories are never published (SITE_EXCLUDE).
   * Served as application/json, revalidated on every request.
   *
   * The one extensionless name allowed is `apple-app-site-association`
   * (Apple's Universal Links file): it is deployed on its own with an
   * explicit `Content-Type: application/json` (S3 would guess
   * octet-stream), and the edge function passes its path through untouched
   * (no `/index.html` appended, no redirect).
   */
  readonly wellKnown?: Record<string, unknown>;
  /**
   * Files published byte for byte at the given site paths (e.g.
   * `{ '.well-known/vettid/pcr-manifest.json': <signed document> }`), for
   * content that lives outside sourceDir and must not be re-serialized.
   * Only `*.json` / `*.txt`: they ride in the revalidating pass.
   */
  readonly files?: Record<string, string>;
  /**
   * The site's JS and CSS carry a hash of their content in their names
   * (HASHED_ASSET, e.g. `js/connect.3f2a9c1b04de.js`, from buildSite).
   * They are cached for a year as immutable, kept across deploys (pages
   * loaded before a deploy still find theirs), and passed to S3 by the
   * 404 check when the file they are a version of is in this build
   * (`js/connect.<any hash>.js`; a made-up name gets the branded 404).
   * member-service addition to vettid.org's construct.
   */
  readonly hashedAssets?: boolean;
}

/** Hex digits of the content hash in a hashed asset's name. */
export const HASH_LENGTH = 12;
/** A hashed asset's name: `<name>.<HASH_LENGTH hex>.js` or `.css`. */
export const HASHED_ASSET = new RegExp(`\\.[0-9a-f]{${HASH_LENGTH}}\\.(js|css)$`);
/** HASHED_ASSET as S3 sync filter globs. */
const HASHED_GLOBS = ['js', 'css'].map((ext) => `*.${'[0-9a-f]'.repeat(HASH_LENGTH)}.${ext}`);

/** Every file the deployment will put in the bucket, as request paths. */
function sitePaths(dir: string): string[] {
  const walk = (d: string): string[] =>
    readdirSync(d).flatMap((n) => {
      const p = join(d, n);
      return statSync(p).isDirectory() ? walk(p) : ['/' + relative(dir, p).split(sep).join('/')];
    });
  // Same exclusions as the deployment, so the 404 file list matches the bucket.
  return walk(dir)
    .filter((p) => !isExcludedSitePath(p.slice(1)))
    .sort();
}

/** The only extensionless file under /.well-known/ (Apple's Universal Links file). */
export const EXTENSIONLESS_WELL_KNOWN = 'apple-app-site-association';

const FUNCTION_CODE_LIMIT = 10 * 1024; // CloudFront Functions hard limit

/**
 * Local junk that must never be published (or counted as a site file):
 * dotfiles/dot-directories (editor state, .env, .DS_Store), swap and backup
 * files, and `*.example.json` config templates. Glob patterns in CDK asset
 * exclude syntax: a pattern without a slash matches a basename at any depth.
 */
export const SITE_EXCLUDE = ['.*', '*.swp', '*~', '*.example.json', '.DS_Store'];

/** True if a site-relative path (e.g. 'js/.app.js.swp') matches SITE_EXCLUDE in any segment. */
export function isExcludedSitePath(relPath: string): boolean {
  return relPath
    .split(/[\\/]/)
    .some((seg) => seg.startsWith('.') || seg.endsWith('.swp') || seg.endsWith('~') || seg.endsWith('.example.json'));
}

/**
 * A static site on S3 + CloudFront at its own host name, with the repo's
 * standard security posture: OAC-only bucket, strict CSP with no inline or
 * third-party script, HSTS, TLS 1.2+ (TLS 1.3 viewers negotiate CloudFront's
 * hybrid post-quantum key exchange), deploy-time generated config, and
 * CloudFront standard access logs in a private per-site bucket (90 days).
 */
export class StaticSite extends Construct {
  readonly bucket: s3.Bucket;
  /** Undefined when `accessLogs` is false. */
  readonly logBucket?: s3.Bucket;
  readonly distribution: cloudfront.Distribution;

  constructor(scope: Construct, id: string, props: StaticSiteProps) {
    super(scope, id);

    // Site content is rebuilt from the repo on every deploy, so the bucket is
    // unnamed; RETAIN still avoids losing it to an accidental stack delete.
    this.bucket = new s3.Bucket(this, 'Bucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    // CloudFront standard (legacy) access logs, as on the public site:
    // CloudFront writes them with an ACL grant, so the bucket must keep ACLs
    // enabled (OBJECT_WRITER). Still private (BLOCK_ALL), TLS-only, SSE-S3.
    // Raw request logs keep 90 days (logging spec §5); cookies never logged.
    const accessLogs = props.accessLogs ?? true;
    if (accessLogs) {
      this.logBucket = new s3.Bucket(this, 'LogBucket', {
        blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
        encryption: s3.BucketEncryption.S3_MANAGED,
        enforceSSL: true,
        objectOwnership: s3.ObjectOwnership.OBJECT_WRITER,
        lifecycleRules: [{ expiration: cdk.Duration.days(90) }],
        removalPolicy: cdk.RemovalPolicy.RETAIN,
      });
    }

    const certificate = new acm.Certificate(this, 'Certificate', {
      domainName: props.hostName,
      validation: acm.CertificateValidation.fromDns(props.hostedZone),
    });

    const csp = [
      "default-src 'none'",
      "script-src 'self'",
      "style-src 'self'",
      ['connect-src', "'self'", ...(props.connectSrc ?? [])].join(' '),
      "img-src 'self'",
      "font-src 'self'",
      "manifest-src 'self'",
      "base-uri 'none'",
      "form-action 'self'",
      "frame-ancestors 'none'",
      // The apps build DOM with createElement/textContent only; with this,
      // any HTML/script string sink (innerHTML, eval, ...) throws.
      "require-trusted-types-for 'script'",
    ].join('; ');

    const headers = new cloudfront.ResponseHeadersPolicy(this, 'Headers', {
      comment: `${props.hostName} security headers`,
      customHeadersBehavior: {
        customHeaders: [
          { header: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=()', override: true },
          // Fallback only (override: false): site files carry their own
          // Cache-Control from the deployment; this catches API responses
          // that forget one, so per-user data never lands in a shared cache.
          { header: 'Cache-Control', value: 'no-store', override: false },
        ],
      },
      securityHeadersBehavior: {
        // Fully self-hosted: no external scripts/styles/fonts. Unlike the
        // public site, no 'unsafe-inline' styles — these apps use stylesheets only.
        contentSecurityPolicy: {
          contentSecurityPolicy: csp,
          override: true,
        },
        contentTypeOptions: { override: true },
        frameOptions: { frameOption: cloudfront.HeadersFrameOption.DENY, override: true },
        referrerPolicy: { referrerPolicy: cloudfront.HeadersReferrerPolicy.NO_REFERRER, override: true },
        strictTransportSecurity: {
          accessControlMaxAge: cdk.Duration.days(365),
          includeSubdomains: true,
          override: true,
        },
      },
    });

    const wellKnown = Object.entries(props.wellKnown ?? {});
    for (const [name] of wellKnown) {
      if (name !== EXTENSIONLESS_WELL_KNOWN && !/^[a-z0-9][a-z0-9.-]*\.json$/.test(name)) throw new Error(`${props.hostName}: wellKnown name ${name} must be a plain *.json file name`);
    }
    const wellKnownJson = wellKnown.filter(([name]) => name !== EXTENSIONLESS_WELL_KNOWN);
    const wellKnownRaw = wellKnown.filter(([name]) => name === EXTENSIONLESS_WELL_KNOWN);
    const wellKnownPaths = wellKnown.map(([name]) => `/.well-known/${name}`);
    const files = Object.entries(props.files ?? {});
    for (const [path] of files) {
      if (!/^[a-z0-9.][a-z0-9._/-]*\.(json|txt)$/.test(path) || path.includes('..') || path.includes('//')) {
        throw new Error(`${props.hostName}: file path ${path} must be a relative *.json or *.txt path`);
      }
    }
    const filePaths = files.map(([path]) => `/${path}`);

    // S3 (OAC) doesn't resolve /path or /path/ to /path/index.html by itself.
    // With notFoundPage, unknown paths are answered here with the branded
    // page and a real 404 (S3 would say 403 for a missing key).
    let notFound = '';
    if (props.notFoundPage) {
      const known = sitePaths(props.sourceDir);
      if (props.runtimeConfig) known.push('/config.json');
      known.push(...wellKnownPaths, ...filePaths);
      const page = readFileSync(join(props.sourceDir, props.notFoundPage), 'utf8');
      const fnHeaders = {
        'content-type': { value: 'text/html; charset=utf-8' },
        'cache-control': { value: 'no-store' },
        'content-security-policy': { value: csp },
        'x-content-type-options': { value: 'nosniff' },
        'x-frame-options': { value: 'DENY' },
        'referrer-policy': { value: 'no-referrer' },
        'strict-transport-security': { value: 'max-age=31536000; includeSubDomains' },
        'permissions-policy': { value: 'camera=(), microphone=(), geolocation=(), payment=()' },
      };
      // Hashed assets: the files they are versions of, e.g.
      // "/js/connect.js" for any /js/connect.<hash>.js.
      const bases = props.hashedAssets ? known.filter((f) => HASHED_ASSET.test(f)).map((f) => f.replace(HASHED_ASSET, '.$1')) : [];
      const hashedCheck = props.hashedAssets
        ? ` && !((m = uri.match(/^(\\/[a-z0-9._/-]+)\\.[0-9a-f]{${HASH_LENGTH}}\\.(js|css)$/)) && HASHED[m[1] + '.' + m[2]])`
        : '';
      notFound = `
  var m;
  if (!FILES[uri]${hashedCheck}) {
    return { statusCode: 404, statusDescription: 'Not Found', headers: ${JSON.stringify(fnHeaders)},
      body: { encoding: 'text', data: NOT_FOUND } };
  }
`;
      notFound = `var FILES = ${JSON.stringify(Object.fromEntries(known.map((f) => [f, 1])))};
var HASHED = ${JSON.stringify(Object.fromEntries(bases.map((f) => [f, 1])))};
var NOT_FOUND = ${JSON.stringify(page)};
@@CHECK@@${notFound}`;
    }
    const [decls, check] = notFound ? notFound.split('@@CHECK@@') : ['', ''];
    const gate = props.requireCookie
      ? `var GATE = ${JSON.stringify({ prefix: props.requireCookie.pathPrefix, cookie: props.requireCookie.cookie, to: props.requireCookie.redirectTo, except: props.requireCookie.except ?? [] })};`
      : 'var GATE = null;';
    const raw = `var RAW = ${JSON.stringify(Object.fromEntries(wellKnownRaw.map(([name]) => [`/.well-known/${name}`, 1])))};`;
    const routes = Object.entries(props.pageRoutes ?? {});
    for (const [prefix, page] of routes) {
      if (!/^\/[a-z0-9-]+\/$/.test(prefix) || !/^\/[a-z0-9/-]+\.html$/.test(page)) throw new Error(`${props.hostName}: pageRoutes ${prefix} -> ${page}: expected '/x/' -> '/x/page.html'`);
    }
    const jsonRoutes = Object.entries(props.jsonRoutes ?? {});
    for (const [prefix, to] of jsonRoutes) {
      if (!/^\/[a-z0-9-]+\/$/.test(prefix) || !/^\/[a-z0-9-][a-z0-9/-]*\/$/.test(to) || to.includes('//')) throw new Error(`${props.hostName}: jsonRoutes ${prefix} -> ${to}: expected '/x/' -> '/y/x/'`);
    }
    if (jsonRoutes.length && props.requireCookie) throw new Error(`${props.hostName}: jsonRoutes redirect before the cookie gate; a site cannot have both`);
    // Empty when unused, so the function of a site without page routes is unchanged.
    const routeDecl = (routes.length ? `\nvar ROUTES = ${JSON.stringify(routes)};` : '')
      + (jsonRoutes.length ? `\nvar JSON_ROUTES = ${JSON.stringify(jsonRoutes)};` : '');
    const jsonCheck = jsonRoutes.length
      ? `\n  // Anything but a browser (no text/html in Accept) at a page's address is sent to its JSON twin.
  var accept = (req.headers.accept && req.headers.accept.value || '').toLowerCase();
  if (accept.indexOf('text/html') === -1) {
    for (var j = 0; j < JSON_ROUTES.length; j++) {
      var rest = uri.indexOf(JSON_ROUTES[j][0]) === 0 ? uri.slice(JSON_ROUTES[j][0].length) : '';
      if (/^[A-Za-z0-9_-]+$/.test(rest)) return { statusCode: 307, statusDescription: 'Temporary Redirect', headers: { location: { value: JSON_ROUTES[j][1] + rest }, 'cache-control': { value: 'no-store' }, vary: { value: 'Accept' } } };
    }
  }`
      : '';
    const routeCheck = jsonCheck + (routes.length
      ? `\n  // One page answers every path under a prefix (a client-side route).\n  for (var i = 0; i < ROUTES.length; i++) { if (uri.indexOf(ROUTES[i][0]) === 0 && uri.length > ROUTES[i][0].length) { req.uri = ROUTES[i][1]; return req; } }`
      : '');
    const rewriteCode = `${decls}
${gate}
${raw}${routeDecl}
function handler(event) {
  var req = event.request;

  var uri = req.uri;
  // Extensionless well-known files are served as they are, never as /x/index.html.
  if (RAW[uri]) { return req; }${routeCheck}
  if (uri.endsWith('/')) {
    uri = uri + 'index.html';
  } else if (uri.lastIndexOf('.') < uri.lastIndexOf('/') + 1) {
    uri = uri + '/index.html';
  }
  // Gate on the normalized path, so /account and /account/ are both covered.
  if (GATE && uri.indexOf(GATE.prefix) === 0 && !(req.cookies && req.cookies[GATE.cookie]) && !GATE.except.some(function (p) { return uri.indexOf(p) === 0; })) {
    return { statusCode: 302, statusDescription: 'Found', headers: { location: { value: GATE.to }, 'cache-control': { value: 'no-store' } } };
  }${check}
  req.uri = uri;
  return req;
}`;
    if (rewriteCode.length > FUNCTION_CODE_LIMIT) {
      throw new Error(`${props.hostName}: viewer-request function is ${rewriteCode.length} bytes (limit ${FUNCTION_CODE_LIMIT}); shrink the 404 page or the site's file list`);
    }
    const rewrite = new cloudfront.Function(this, 'Rewrite', {
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      comment: props.notFoundPage ? 'Clean URLs + branded 404 for unknown paths' : 'Clean URLs: /x and /x/ -> /x/index.html',
      code: cloudfront.FunctionCode.fromInline(rewriteCode),
    });

    const additionalBehaviors: Record<string, cloudfront.BehaviorOptions> = {};
    if (props.apiOriginDomain) {
      // Forward only what the API uses: cookies (session), query strings, the
      // CSRF and content-type headers, the apps' request signature
      // (X-VettID-App, MEMBER-API 2.0.0: not Authorization, which an origin
      // request policy cannot forward) and the viewer's address (rate limits).
      const apiRequests = new cloudfront.OriginRequestPolicy(this, 'ApiOriginRequests', {
        comment: `${props.hostName} /api/*`,
        cookieBehavior: cloudfront.OriginRequestCookieBehavior.all(),
        queryStringBehavior: cloudfront.OriginRequestQueryStringBehavior.all(),
        // The standard set; member-service-stack.ts's API_FORWARD_HEADERS matches it.
        headerBehavior: cloudfront.OriginRequestHeaderBehavior.allowList(...(props.apiForwardHeaders ?? ['Content-Type', 'X-VettID-CSRF', 'X-VettID-App', 'CloudFront-Viewer-Address'])),
      });
      additionalBehaviors['/api/*'] = {
        origin: new origins.HttpOrigin(props.apiOriginDomain, { customHeaders: props.apiOriginHeaders }),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
        originRequestPolicy: apiRequests,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
        responseHeadersPolicy: headers,
      };
    }

    this.distribution = new cloudfront.Distribution(this, 'Distribution', {
      comment: props.hostName,
      domainNames: [props.hostName],
      certificate,
      minimumProtocolVersion: props.tls13Only
        ? cloudfront.SecurityPolicyProtocol.TLS_V1_3_2025
        : cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021,
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
      defaultRootObject: 'index.html',
      webAclId: props.webAclArn,
      ...(accessLogs
        ? {
            enableLogging: true,
            logBucket: this.logBucket,
            logFilePrefix: 'cloudfront/',
            logIncludesCookies: false, // logging spec §5
          }
        : { enableLogging: false }),
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(this.bucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
        responseHeadersPolicy: headers,
        functionAssociations: [{ eventType: cloudfront.FunctionEventType.VIEWER_REQUEST, function: rewrite }],
      },
      additionalBehaviors,
    });

    const target = route53.RecordTarget.fromAlias(new route53targets.CloudFrontTarget(this.distribution));
    new route53.ARecord(this, 'Alias', { zone: props.hostedZone, recordName: props.hostName, target });
    new route53.AaaaRecord(this, 'AliasV6', { zone: props.hostedZone, recordName: props.hostName, target });

    // Passes as on the main site: HTML/JSON revalidate every visit, static
    // assets cache for a week. Each pass's include/exclude filter also
    // scopes its pruning to its own files. config.json rides in the
    // revalidating pass so it is never stale and never pruned. With
    // `hashedAssets`, a third pass caches those for a year and never
    // prunes, so a page loaded before a deploy still finds its files; the
    // pages go out only after it, so a new page never names a missing one.
    const revalidate = ['*.html', '*.json', '*.txt', '*.xml', ...(props.revalidate ?? [])];
    const hashed = props.hashedAssets ? HASHED_GLOBS : [];
    const rawKeys = wellKnownRaw.map(([name]) => `.well-known/${name}`);
    const content = s3deploy.Source.asset(props.sourceDir, { exclude: SITE_EXCLUDE });
    const immutable = props.hashedAssets
      ? new s3deploy.BucketDeployment(this, 'DeployImmutable', {
          sources: [content],
          destinationBucket: this.bucket,
          exclude: ['*'],
          include: hashed,
          prune: false,
          cacheControl: [s3deploy.CacheControl.fromString('public, max-age=31536000, immutable')],
        })
      : undefined;
    const assetOptions = {
      sources: [content],
      destinationBucket: this.bucket,
      // The extensionless well-known file has its own deployment below.
      exclude: [...revalidate, ...hashed, ...rawKeys],
      cacheControl: [s3deploy.CacheControl.fromString('public, max-age=604800')],
    };
    // With hashedAssets the weekly pass uploads before the pages (a new
    // font or image is there before a page names it) without pruning,
    // and a second pass with the same filters prunes after them (a file
    // a page still being replaced names stays until then).
    const assets = new s3deploy.BucketDeployment(this, 'DeployAssets', {
      ...assetOptions,
      ...(props.hashedAssets ? { prune: false } : { distribution: this.distribution, distributionPaths: ['/*'] }),
    });
    const html = new s3deploy.BucketDeployment(this, 'DeployHtml', {
      sources: [
        content,
        ...(props.runtimeConfig ? [s3deploy.Source.jsonData('config.json', props.runtimeConfig)] : []),
        ...wellKnownJson.map(([name, doc]) => s3deploy.Source.jsonData(`.well-known/${name}`, doc)),
        ...files.map(([path, body]) => s3deploy.Source.data(path, body)),
      ],
      destinationBucket: this.bucket,
      exclude: ['*'],
      include: revalidate,
      cacheControl: [s3deploy.CacheControl.fromString('no-cache, must-revalidate')],
      distribution: this.distribution,
      distributionPaths: ['/*'],
    });
    if (immutable) {
      html.node.addDependency(immutable, assets);
      const prune = new s3deploy.BucketDeployment(this, 'PruneAssets', {
        ...assetOptions,
        distribution: this.distribution,
        distributionPaths: ['/*'],
      });
      prune.node.addDependency(html);
    }

    // Apple fetches /.well-known/apple-app-site-association (no extension):
    // S3 would label it binary/octet-stream, so this deployment sets
    // application/json explicitly. Revalidated on every request.
    if (wellKnownRaw.length) {
      new s3deploy.BucketDeployment(this, 'DeployWellKnownRaw', {
        sources: wellKnownRaw.map(([name, doc]) => s3deploy.Source.jsonData(`.well-known/${name}`, doc)),
        destinationBucket: this.bucket,
        exclude: ['*'],
        include: rawKeys,
        contentType: 'application/json',
        cacheControl: [s3deploy.CacheControl.fromString('no-cache, must-revalidate')],
        distribution: this.distribution,
        distributionPaths: wellKnownRaw.map(([name]) => `/.well-known/${name}`),
      });
    }
  }
}
