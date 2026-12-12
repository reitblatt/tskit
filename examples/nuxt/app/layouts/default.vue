<script setup lang="ts">
const session = useSessionState();
const route = useRoute();
const flash = computed(() => (typeof route.query.flash === 'string' ? route.query.flash : null));
</script>

<template>
  <div>
    <header>
      <NuxtLink class="brand" to="/">tskit example</NuxtLink>
      <template v-if="session.user && session.me">
        <NuxtLink to="/notifications" data-testid="nav-notifications">
          Notifications<template v-if="session.me.unread">&nbsp;<span class="badge" data-testid="unread-count">{{ session.me.unread }}</span></template>
        </NuxtLink>
        <NuxtLink to="/me">My posts</NuxtLink>
        <NuxtLink to="/reports">My reports</NuxtLink>
        <NuxtLink to="/account">Account</NuxtLink>
        <span>
          <NuxtLink :to="`/users/${session.user.username}`" data-testid="whoami">@{{ session.user.username }}</NuxtLink>
          <b v-if="!session.me.active" data-testid="suspended-badge"> (suspended)</b>
        </span>
        <form class="inline" method="post" action="/logout"><button class="link">Log out</button></form>
      </template>
      <template v-else>
        <NuxtLink to="/login">Log in</NuxtLink>
        <NuxtLink to="/signup">Sign up</NuxtLink>
      </template>
    </header>
    <SuspendedBanner v-if="session.user" :me="session.me" />
    <p v-if="flash" class="flash" data-testid="flash">{{ flash }}</p>
    <slot />
  </div>
</template>
