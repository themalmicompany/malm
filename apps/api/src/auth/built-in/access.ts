import { createAccessControl } from 'better-auth/plugins/access';

/**
 * Organization roles for the built-in instance. This copies the organization
 * plugin's default statements for 1.7.28 and adds the `apiKey` resource that
 * `@better-auth/api-key` checks: owners and admins manage organization API keys,
 * members manage none. Without it, only the owner role (which the plugin lets
 * bypass every check) could create, list or revoke a key.
 *
 * Any other role change must keep the defaults above intact, because invitations,
 * membership and organization settings use the same statements.
 */
export const organizationAccess = createAccessControl({
  organization: ['update', 'delete'],
  member: ['create', 'update', 'delete'],
  invitation: ['create', 'cancel'],
  team: ['create', 'update', 'delete'],
  ac: ['create', 'read', 'update', 'delete'],
  apiKey: ['create', 'read', 'update', 'delete'],
});

export const organizationRoles = {
  owner: organizationAccess.newRole({
    organization: ['update', 'delete'],
    member: ['create', 'update', 'delete'],
    invitation: ['create', 'cancel'],
    team: ['create', 'update', 'delete'],
    ac: ['create', 'read', 'update', 'delete'],
    apiKey: ['create', 'read', 'update', 'delete'],
  }),
  admin: organizationAccess.newRole({
    organization: ['update'],
    member: ['create', 'update', 'delete'],
    invitation: ['create', 'cancel'],
    team: ['create', 'update', 'delete'],
    ac: ['create', 'read', 'update', 'delete'],
    apiKey: ['create', 'read', 'update', 'delete'],
  }),
  member: organizationAccess.newRole({
    organization: [],
    member: [],
    invitation: [],
    team: [],
    ac: ['read'],
    apiKey: [],
  }),
};
