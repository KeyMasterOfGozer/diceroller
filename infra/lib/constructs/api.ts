import * as path from 'path';
import { Construct } from 'constructs';
import * as cdk from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as iam from 'aws-cdk-lib/aws-iam';
import { NodejsFunction, BundlingOptions } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as apigw from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import { HttpJwtAuthorizer } from 'aws-cdk-lib/aws-apigatewayv2-authorizers';

interface ApiProps {
  table: dynamodb.Table;
  userPool: cognito.UserPool;
  webClient: cognito.UserPoolClient;
}

// Path to the backend handlers from this file
const HANDLERS_DIR = path.join(__dirname, '../../../packages/backend/src/handlers');

export class DiceRollerApi extends Construct {
  public readonly api: apigw.HttpApi;

  constructor(scope: Construct, id: string, props: ApiProps) {
    super(scope, id);

    const { table, userPool, webClient } = props;

    // ── Secrets Manager: D&D Beyond credentials ───────────────────────────
    // Placeholder secret — populate via console or CLI before Phase 2.
    const dndBeyondSecret = new secretsmanager.Secret(this, 'DndBeyondSecret', {
      secretName: 'dice-roller/dndbeyond-credentials',
      description: 'D&D Beyond OAuth2 client credentials (clientId + clientSecret)',
      // Initial value — replace with real credentials before enabling the feature
      secretStringValue: cdk.SecretValue.unsafePlainText(
        JSON.stringify({ clientId: 'PLACEHOLDER', clientSecret: 'PLACEHOLDER' })
      ),
    });

    // ── Shared Lambda config ──────────────────────────────────────────────
    const sharedEnv = {
      TABLE_NAME: table.tableName,
      NODE_OPTIONS: '--enable-source-maps',
    };

    const sharedBundling: BundlingOptions = {
      minify: true,
      sourceMap: true,
      target: 'node24',
    };

    // Each function gets its own stack-managed log group. This replaces the
    // deprecated `logRetention` prop, which made CDK deploy an extra helper
    // Lambda (on a CDK-chosen Node runtime) just to set retention.
    function makeFn(
      ctx: Construct,
      fnId: string,
      entryFile: string,
      extraEnv?: Record<string, string>
    ) {
      const logGroup = new logs.LogGroup(ctx, `${fnId}Logs`, {
        retention: logs.RetentionDays.TWO_WEEKS,
      });
      return new NodejsFunction(ctx, fnId, {
        entry: path.join(HANDLERS_DIR, entryFile),
        handler: 'handler',
        runtime: lambda.Runtime.NODEJS_24_X,
        architecture: lambda.Architecture.ARM_64,
        timeout: cdk.Duration.seconds(30),
        memorySize: 256,
        environment: { ...sharedEnv, ...extraEnv },
        bundling: sharedBundling,
        logGroup,
      });
    }

    // ── Lambda functions ──────────────────────────────────────────────────
    const meFn          = makeFn(this, 'MeFn',          'me.ts');
    const charactersFn  = makeFn(this, 'CharactersFn',  'characters.ts');
    const macrosFn      = makeFn(this, 'MacrosFn',      'macros.ts');
    const sharingFn     = makeFn(this, 'SharingFn',     'sharing.ts');
    const dndBeyondFn   = makeFn(this, 'DndBeyondFn',   'dndbeyond.ts', {
      DNDBEYOND_SECRET_ARN: dndBeyondSecret.secretArn,
    });

    // Admin Lambda — reads the other functions' stack-managed log groups
    const adminFn = makeFn(this, 'AdminFn', 'admin.ts', {
      USER_POOL_ID:        userPool.userPoolId,
      LOG_GROUP_ME:        meFn.logGroup.logGroupName,
      LOG_GROUP_CHARACTERS:charactersFn.logGroup.logGroupName,
      LOG_GROUP_MACROS:    macrosFn.logGroup.logGroupName,
      LOG_GROUP_SHARING:   sharingFn.logGroup.logGroupName,
      LOG_GROUP_DNDBEYOND: dndBeyondFn.logGroup.logGroupName,
    });

    // ── IAM: DynamoDB access ──────────────────────────────────────────────
    table.grantReadWriteData(meFn);
    table.grantReadWriteData(charactersFn);
    table.grantReadWriteData(macrosFn);
    table.grantReadWriteData(sharingFn);
    table.grantReadWriteData(dndBeyondFn);

    // ── IAM: Secrets Manager (dndbeyond Lambda only) ──────────────────────
    dndBeyondSecret.grantRead(dndBeyondFn);

    // ── IAM: Admin Lambda ─────────────────────────────────────────────────
    adminFn.addToRolePolicy(new iam.PolicyStatement({
      actions: [
        'cognito-idp:ListUsers',
        'cognito-idp:AdminDisableUser',
        'cognito-idp:AdminEnableUser',
        'cognito-idp:AdminDeleteUser',
        'cognito-idp:AdminResetUserPassword',
      ],
      resources: [userPool.userPoolArn],
    }));

    // Restrict CloudWatch access to the five non-admin Lambda log groups — no wildcard.
    // adminFn is intentionally excluded: LOG_GROUP_ADMIN is not set in the env, so the
    // handler never queries its own logs.
    const logFunctions = [meFn, charactersFn, macrosFn, sharingFn, dndBeyondFn];
    adminFn.addToRolePolicy(new iam.PolicyStatement({
      actions: [
        'logs:FilterLogEvents',
        'logs:DescribeLogGroups',
        'logs:DescribeLogStreams',
      ],
      resources: logFunctions.flatMap(fn => [
        `arn:aws:logs:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:log-group:${fn.logGroup.logGroupName}`,
        `arn:aws:logs:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:log-group:${fn.logGroup.logGroupName}:*`,
      ]),
    }));

    // ── JWT Authorizer (Cognito) ──────────────────────────────────────────
    const jwtAuthorizer = new HttpJwtAuthorizer('CognitoAuthorizer', userPool.userPoolProviderUrl, {
      jwtAudience: [webClient.userPoolClientId],
    });

    // ── HTTP API ──────────────────────────────────────────────────────────
    this.api = new apigw.HttpApi(this, 'HttpApi', {
      apiName: 'DiceRollerApi',
      description: 'D&D Dice Roller REST API',
      corsPreflight: {
        allowOrigins: [
          'http://localhost:5173',   // Vite dev server
          'http://localhost:4173',   // Vite preview
          'https://diceroller.oldforest.net',
        ],
        allowMethods: [
          apigw.CorsHttpMethod.GET,
          apigw.CorsHttpMethod.POST,
          apigw.CorsHttpMethod.PUT,
          apigw.CorsHttpMethod.DELETE,
          apigw.CorsHttpMethod.OPTIONS,
        ],
        allowHeaders: ['Authorization', 'Content-Type'],
        maxAge: cdk.Duration.days(1),
      },
    });

    // Helper: add a route with the default JWT authorizer
    const auth = { authorizer: jwtAuthorizer };

    const meInt         = new HttpLambdaIntegration('MeInt',         meFn);
    const charsInt      = new HttpLambdaIntegration('CharsInt',      charactersFn);
    const macrosInt     = new HttpLambdaIntegration('MacrosInt',     macrosFn);
    const sharingInt    = new HttpLambdaIntegration('SharingInt',    sharingFn);
    const dndInt        = new HttpLambdaIntegration('DndInt',        dndBeyondFn);
    const adminInt      = new HttpLambdaIntegration('AdminInt',      adminFn);

    // ── /me ───────────────────────────────────────────────────────────────
    this.api.addRoutes({ path: '/me',    methods: [apigw.HttpMethod.GET, apigw.HttpMethod.PUT], integration: meInt, ...auth });

    // ── /characters ───────────────────────────────────────────────────────
    this.api.addRoutes({ path: '/characters',                                      methods: [apigw.HttpMethod.GET, apigw.HttpMethod.POST],          integration: charsInt, ...auth });
    this.api.addRoutes({ path: '/characters/{id}',                                 methods: [apigw.HttpMethod.GET, apigw.HttpMethod.PUT, apigw.HttpMethod.DELETE], integration: charsInt, ...auth });
    this.api.addRoutes({ path: '/characters/{id}/vars',                            methods: [apigw.HttpMethod.GET, apigw.HttpMethod.PUT],           integration: charsInt, ...auth });

    // ── /characters/{id}/macros ───────────────────────────────────────────
    this.api.addRoutes({ path: '/characters/{id}/macros',                          methods: [apigw.HttpMethod.GET, apigw.HttpMethod.POST],          integration: macrosInt, ...auth });
    this.api.addRoutes({ path: '/characters/{id}/macros/order',                    methods: [apigw.HttpMethod.PUT],                                 integration: macrosInt, ...auth });
    this.api.addRoutes({ path: '/characters/{id}/macros/{macroId}',               methods: [apigw.HttpMethod.GET, apigw.HttpMethod.PUT, apigw.HttpMethod.DELETE], integration: macrosInt, ...auth });

    // ── Sharing ───────────────────────────────────────────────────────────
    this.api.addRoutes({ path: '/characters/{id}/macros/{macroId}/share',          methods: [apigw.HttpMethod.POST, apigw.HttpMethod.DELETE],       integration: sharingInt, ...auth });
    this.api.addRoutes({ path: '/characters/{id}/macros/import/{token}',           methods: [apigw.HttpMethod.POST],                                integration: sharingInt, ...auth });
    // GET /shared/{token} is public — no authorizer
    this.api.addRoutes({ path: '/shared/{token}',                                  methods: [apigw.HttpMethod.GET],                                 integration: sharingInt });

    // ── D&D Beyond OAuth + import ─────────────────────────────────────────
    this.api.addRoutes({ path: '/dndbeyond/token',                                 methods: [apigw.HttpMethod.POST],                                integration: dndInt, ...auth });
    // POST so the CobaltSession token travels in the request body, not a query param
    this.api.addRoutes({ path: '/dndbeyond/characters',                            methods: [apigw.HttpMethod.POST],                                integration: dndInt, ...auth });
    this.api.addRoutes({ path: '/characters/{id}/import/dndbeyond/{ddbCharId}',   methods: [apigw.HttpMethod.POST],                                integration: dndInt, ...auth });

    // ── Admin ─────────────────────────────────────────────────────────────
    // All admin routes require a valid JWT (Cognito auth); the Lambda itself
    // enforces membership in the "Admins" group.
    this.api.addRoutes({ path: '/admin/users',                                     methods: [apigw.HttpMethod.GET],                                 integration: adminInt, ...auth });
    this.api.addRoutes({ path: '/admin/users/{username}/disable',                  methods: [apigw.HttpMethod.POST],                                integration: adminInt, ...auth });
    this.api.addRoutes({ path: '/admin/users/{username}/enable',                   methods: [apigw.HttpMethod.POST],                                integration: adminInt, ...auth });
    this.api.addRoutes({ path: '/admin/users/{username}/reset-password',           methods: [apigw.HttpMethod.POST],                                integration: adminInt, ...auth });
    this.api.addRoutes({ path: '/admin/users/{username}',                          methods: [apigw.HttpMethod.DELETE],                              integration: adminInt, ...auth });
    this.api.addRoutes({ path: '/admin/logs',                                      methods: [apigw.HttpMethod.GET],                                 integration: adminInt, ...auth });

    // ── Stage-level throttling (C2) ───────────────────────────────────────
    // API Gateway HTTP API creates a $default stage automatically; we reach into
    // it via the L1 escape hatch to add per-stage default route settings.
    const cfnDefaultStage = this.api.defaultStage!.node.defaultChild as apigw.CfnStage;
    cfnDefaultStage.defaultRouteSettings = {
      throttlingBurstLimit: 200,   // max concurrent in-flight requests
      throttlingRateLimit:  100,   // steady-state requests/second
    };

    // ── Output ────────────────────────────────────────────────────────────
    new cdk.CfnOutput(scope, 'ApiUrl', {
      value: this.api.apiEndpoint,
      description: 'API Gateway HTTP API endpoint URL',
      exportName: 'DiceRollerApiUrl',
    });

    new cdk.CfnOutput(scope, 'DndBeyondSecretArn', {
      value: dndBeyondSecret.secretArn,
      description: 'ARN of the D&D Beyond credentials secret (populate before Phase 2)',
    });
  }
}
