/**
 * A made-up plan with a value containing `Secret-` in every place where
 * Terraform writes a sensitive value in clear text.
 */
export function planWithSecrets() {
  const root_module = {
    resources: [{
      address: 'aws_db_instance.main',
      type: 'aws_db_instance',
      name: 'main',
      values: { instance_class: 'db.t3.medium', password: 'Secret-state' },
      sensitive_values: { password: true }
    }],
    child_modules: [{
      address: 'module.cache',
      resources: [{
        address: 'module.cache.aws_elasticache_cluster.main',
        type: 'aws_elasticache_cluster',
        name: 'main',
        values: { auth: [{ token: 'Secret-child' }] },
        sensitive_values: { auth: [{ token: true }] }
      }]
    }]
  };
  const outputs = { password: { sensitive: true, value: 'Secret-output' } };

  return {
    format_version: '1.2',
    variables: { password: { value: 'Secret-variable' } },
    resource_changes: [{
      address: 'aws_db_instance.main',
      type: 'aws_db_instance',
      name: 'main',
      change: {
        actions: ['update'],
        before: { instance_class: 'db.t3.medium', password: 'Secret-old' },
        after: { instance_class: 'db.t3.medium', password: 'Secret-new' },
        before_sensitive: { password: true },
        after_sensitive: { password: true },
        generated_config: 'password = "Secret-generated"'
      }
    }],
    resource_drift: [{
      address: 'aws_db_instance.main',
      change: { before: { password: 'Secret-drift' }, before_sensitive: { password: true } }
    }],
    output_changes: { password: { after: 'Secret-output', after_sensitive: true } },
    planned_values: { outputs, root_module },
    prior_state: { values: { outputs, root_module } },
    configuration: {
      provider_config: { aws: { expressions: { secret_key: { constant_value: 'Secret-provider' } } } },
      root_module: {
        variables: { password: { default: 'Secret-default', sensitive: true } },
        resources: [{
          address: 'aws_db_instance.main',
          expressions: {
            password: { constant_value: 'Secret-literal' },
            kms_key_id: { references: ['aws_kms_key.db.arn', 'aws_kms_key.db'] },
            login: [{ pass: { constant_value: 'Secret-nested' } }]
          },
          provisioners: [{ type: 'local-exec', expressions: { command: { constant_value: 'Secret-command' } } }]
        }],
        module_calls: {
          cache: {
            expressions: { token: { constant_value: 'Secret-argument' } },
            module: { variables: { token: { default: 'Secret-child-default' } }, outputs: { id: { expression: { references: ['aws_elasticache_cluster.main.id'] } } } }
          }
        }
      }
    }
  };
}
