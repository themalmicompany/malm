import type { FastifyReply } from 'fastify';
import { sendPage, type HtmlPage } from './page-shell.ts';

/**
 * The signed-in member view: the organizations the user belongs to, the active
 * one's members and its pending invitations. Owners and admins get Remove on the
 * rows the server allows; members see the same list read-only. The page never
 * decides authority alone: every action still runs the plugin's permission check.
 */
const membersPage: HtmlPage = {
  title: 'Organization members',
  body: `      <h1>Organization members</h1>
      <p class="lede">See who belongs to your organization and manage its members.</p>
      <div id="status" class="status" role="status" aria-live="polite"></div>
      <span id="invitations-error" class="status error" role="status"></span>
      <noscript>
        <p class="status error">This page needs JavaScript. Enable it and reload.</p>
      </noscript>

      <section id="signed-out-section" aria-labelledby="signed-out-heading" hidden>
        <h2 id="signed-out-heading" tabindex="-1">Sign in to continue</h2>
        <p>Sign in with your Malm account.</p>
        <p><a href="/sign-in">Go to sign in</a></p>
      </section>

      <section id="no-organization-section" aria-labelledby="no-organization-heading" hidden>
        <h2 id="no-organization-heading" tabindex="-1">No organization yet</h2>
        <p>You are not a member of any organization. Ask your organization admin for an invitation.</p>
        <button type="button" id="no-organization-sign-out" class="secondary">Sign out</button>
      </section>

      <section id="organization-section" aria-labelledby="active-organization" hidden>
        <h2 id="active-organization" tabindex="-1"></h2>
        <div id="selector-wrap" hidden>
          <label for="organization-select">Organization</label>
          <select id="organization-select"></select>
        </div>
        <p id="your-role" class="hint"></p>
        <table>
          <caption>Members</caption>
          <thead>
            <tr>
              <th scope="col">Member</th>
              <th scope="col">Role</th>
              <th scope="col">Actions</th>
            </tr>
          </thead>
          <tbody id="member-rows"></tbody>
        </table>
        <div id="invitations-wrap" hidden>
          <h3 id="invitations-heading">Pending invitations</h3>
          <ul id="invitation-items" aria-labelledby="invitations-heading"></ul>
        </div>
        <button type="button" id="sign-out-button" class="secondary">Sign out</button>
      </section>`,
  script: `        var signedOutSection = document.getElementById('signed-out-section');
        var noOrganizationSection = document.getElementById('no-organization-section');
        var organizationSection = document.getElementById('organization-section');
        var signedOutHeading = document.getElementById('signed-out-heading');
        var noOrganizationHeading = document.getElementById('no-organization-heading');
        var activeOrganization = document.getElementById('active-organization');
        var selectorWrap = document.getElementById('selector-wrap');
        var organizationSelect = document.getElementById('organization-select');
        var yourRole = document.getElementById('your-role');
        var memberRows = document.getElementById('member-rows');
        var invitationsWrap = document.getElementById('invitations-wrap');
        var invitationItems = document.getElementById('invitation-items');
        var invitationsError = document.getElementById('invitations-error');
        var signOutButton = document.getElementById('sign-out-button');
        var noOrganizationSignOut = document.getElementById('no-organization-sign-out');
        var state = {
          user: null,
          organizations: [],
          organizationId: '',
          role: '',
          members: []
        };
        var messages = {
          rateLimited: 'Too many attempts. Wait a few minutes, then try again.',
          sessionExpired: 'Your session expired. Sign in again.',
          noOrganization:
            'You are not a member of any organization. Ask your organization admin for an invitation.',
          generic: 'Something went wrong. Reload the page and try again.'
        };

        function sections() {
          return [signedOutSection, noOrganizationSection, organizationSection];
        }

        function show(section) {
          sections().forEach(function (item) {
            item.hidden = item !== section;
          });
          if (section === signedOutSection) signedOutHeading.focus();
          if (section === noOrganizationSection) noOrganizationHeading.focus();
        }

        function rolesOf(role) {
          return String(role || '')
            .split(',')
            .map(function (part) { return part.trim(); })
            .filter(Boolean);
        }

        function roleLabel(role) {
          return rolesOf(role).join(', ');
        }

        function isAdminRole(role) {
          return rolesOf(role).some(function (part) {
            return part === 'owner' || part === 'admin';
          });
        }

        function isOwnerRole(role) {
          return rolesOf(role).indexOf('owner') !== -1;
        }

        function memberLabel(member) {
          var name = member.user && member.user.name ? member.user.name : '';
          var email = member.user && member.user.email ? member.user.email : '';
          if (name && email) return name + ' — ' + email;
          return name || email || 'Unknown member';
        }

        function isSessionExpiry(result) {
          var code = bodyCode(result);
          return result.status === 401 && (!code || code === 'UNAUTHORIZED');
        }

        function failure(result, prefix = '') {
          if (isSessionExpiry(result)) {
            setStatus(prefix + messages.sessionExpired, 'error');
            show(signedOutSection);
            return;
          }
          if (result.status === 429) {
            setStatus(prefix + messages.rateLimited, 'error');
            return;
          }
          if (bodyCode(result) === 'ORG_NOT_SELECTED') {
            setStatus(prefix + messages.noOrganization, 'error');
            show(noOrganizationSection);
            return;
          }
          setStatus(prefix + (bodyMessage(result) || messages.generic), 'error');
        }

        function canRemove(member) {
          if (!state.user || member.userId === state.user.id) return false;
          if (!isAdminRole(state.role)) return false;
          if (!isOwnerRole(member.role)) return true;
          var owners = state.members.filter(function (item) {
            return isOwnerRole(item.role);
          }).length;
          return isOwnerRole(state.role) && owners > 1;
        }

        function renderMembers() {
          memberRows.replaceChildren();
          state.members.forEach(function (member) {
            var row = document.createElement('tr');
            var identity = document.createElement('td');
            identity.textContent = memberLabel(member);
            var role = document.createElement('td');
            role.textContent = roleLabel(member.role);
            var actions = document.createElement('td');
            if (canRemove(member)) {
              var button = document.createElement('button');
              button.type = 'button';
              button.className = 'secondary';
              button.textContent = 'Remove';
              button.setAttribute('aria-label', 'Remove ' + memberLabel(member));
              button.addEventListener('click', function () {
                removeMember(member, button);
              });
              actions.appendChild(button);
            }
            row.appendChild(identity);
            row.appendChild(role);
            row.appendChild(actions);
            memberRows.appendChild(row);
          });
        }

        function renderInvitations(invitations) {
          invitationItems.replaceChildren();
          invitations.forEach(function (invitation) {
            var item = document.createElement('li');
            var expires = new Date(invitation.expiresAt);
            item.textContent =
              invitation.email +
              ' — ' +
              roleLabel(invitation.role) +
              ' — expires ' +
              (isNaN(expires.getTime()) ? invitation.expiresAt : expires.toLocaleString());
            invitationItems.appendChild(item);
          });
          invitationsWrap.hidden = invitations.length === 0;
        }

        async function loadInvitations() {
          if (!isAdminRole(state.role)) {
            invitationsWrap.hidden = true;
            return;
          }
          var result = await request(
            '/api/auth/organization/list-invitations?organizationId=' +
              encodeURIComponent(state.organizationId)
          );
          if (!result.ok || !Array.isArray(result.body)) {
            invitationItems.replaceChildren();
            invitationsError.textContent =
              'Could not load pending invitations. Reload the page to try again.';
            invitationsWrap.hidden = false;
            return;
          }
          renderInvitations(
            result.body.filter(function (invitation) {
              return (
                invitation.status === 'pending' &&
                new Date(invitation.expiresAt).getTime() > Date.now()
              );
            })
          );
        }

        async function loadOrganization(removalMessage = '') {
          invitationsError.textContent = '';
          setStatus('Loading members…', '');
          var result = await request(
            '/api/auth/organization/list-members?organizationId=' +
              encodeURIComponent(state.organizationId)
          );
          if (!result.ok || !result.body || !Array.isArray(result.body.members)) {
            failure(
              result,
              removalMessage ? removalMessage + ' Could not refresh the member list. ' : ''
            );
            return false;
          }
          state.members = result.body.members;
          var self = state.members.filter(function (member) {
            return state.user && member.userId === state.user.id;
          })[0];
          state.role = self ? self.role : '';
          var organization = state.organizations.filter(function (item) {
            return item.id === state.organizationId;
          })[0];
          activeOrganization.textContent = organization ? organization.name : 'Organization';
          yourRole.textContent = self
            ? 'You are signed in as ' + roleLabel(self.role) + '.'
            : '';
          renderMembers();
          await loadInvitations();
          setStatus(removalMessage, removalMessage ? 'ok' : '');
          show(organizationSection);
          return true;
        }

        async function selectOrganization(organizationId, persist) {
          var previous = state.organizationId;
          state.organizationId = organizationId;
          if (persist) {
            setStatus('Switching organization…', '');
            var result = await post('/api/auth/organization/set-active', {
              organizationId: organizationId
            });
            if (!result.ok) {
              state.organizationId = previous;
              organizationSelect.value = previous;
              failure(result);
              return;
            }
          }
          await loadOrganization();
        }

        async function removeMember(member, button) {
          if (!window.confirm('Remove ' + memberLabel(member) + ' from this organization?')) {
            return;
          }
          button.disabled = true;
          setStatus('Removing…', '');
          var result = await post('/api/auth/organization/remove-member', {
            memberIdOrEmail: member.id,
            organizationId: state.organizationId
          });
          if (result.ok) {
            var successMessage = 'Removed ' + memberLabel(member) + '.';
            if (await loadOrganization(successMessage)) activeOrganization.focus();
            return;
          }
          button.disabled = false;
          failure(result);
        }

        async function begin() {
          setStatus('Checking your session…', '');
          var session = await request('/api/auth/get-session');
          if (session.status === 401 || !session.body || !session.body.user) {
            setStatus('', '');
            show(signedOutSection);
            return;
          }
          state.user = session.body.user;
          setStatus('', '');
          var result = await request('/api/auth/organization/list');
          if (!result.ok || !Array.isArray(result.body)) {
            failure(result);
            return;
          }
          if (result.body.length === 0) {
            setStatus('', '');
            show(noOrganizationSection);
            return;
          }
          state.organizations = result.body;
          organizationSelect.replaceChildren();
          result.body.forEach(function (organization) {
            var option = document.createElement('option');
            option.value = organization.id;
            option.textContent = organization.name;
            organizationSelect.appendChild(option);
          });
          selectorWrap.hidden = result.body.length < 2;
          var active = session.body.session ? session.body.session.activeOrganizationId : undefined;
          var selected = result.body.filter(function (organization) {
            return organization.id === active;
          })[0];
          var organizationId = selected ? selected.id : result.body[0].id;
          organizationSelect.value = organizationId;
          await selectOrganization(organizationId, organizationId !== active);
        }

        organizationSelect.addEventListener('change', function () {
          selectOrganization(organizationSelect.value, true);
        });

        async function signOut(button) {
          button.disabled = true;
          setStatus('Signing out…', '');
          var result = await post('/api/auth/sign-out', {});
          button.disabled = false;
          if (result.ok) {
            window.location.assign('/sign-in');
            return;
          }
          setStatus(messages.generic, 'error');
        }

        signOutButton.addEventListener('click', function () {
          signOut(signOutButton);
        });

        noOrganizationSignOut.addEventListener('click', function () {
          signOut(noOrganizationSignOut);
        });

        begin();`,
};

/** Sends the page with its per-response nonce and headers. */
export const sendMembersPage = (reply: FastifyReply) => sendPage(reply, membersPage);
