import React, { useCallback, useMemo } from 'react';
import { PanResponder, View } from 'react-native';
import { Tabs, usePathname, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { theme } from '@/constants/theme';

const TAB_ROUTES = ['/', '/history', '/actions', '/insights', '/settings'] as const;
const SWIPE_DISTANCE = 72;
const SWIPE_VELOCITY = 0.35;

function getActiveTabIndex(pathname: string) {
  if (pathname === '/' || pathname === '/index') {
    return 0;
  }

  const exactIndex = TAB_ROUTES.findIndex((route) => route === pathname);
  return exactIndex >= 0 ? exactIndex : 0;
}

export default function TabsLayout() {
  const pathname = usePathname();
  const router = useRouter();

  const moveToAdjacentTab = useCallback(
    (direction: 'next' | 'previous') => {
      const activeIndex = getActiveTabIndex(pathname);
      const nextIndex = direction === 'next' ? activeIndex + 1 : activeIndex - 1;

      // Do not wrap around: reaching the first or last tab should feel like
      // reaching the end of a row of pages.
      if (nextIndex < 0 || nextIndex >= TAB_ROUTES.length) {
        return;
      }

      router.navigate(TAB_ROUTES[nextIndex]);
    },
    [pathname, router]
  );

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        // Vertical scrolls keep their normal behaviour. The responder only
        // activates after a deliberate horizontal drag.
        onMoveShouldSetPanResponder: (_, gesture) =>
          Math.abs(gesture.dx) > 16 && Math.abs(gesture.dx) > Math.abs(gesture.dy) * 1.4,
        onMoveShouldSetPanResponderCapture: (_, gesture) =>
          Math.abs(gesture.dx) > 16 && Math.abs(gesture.dx) > Math.abs(gesture.dy) * 1.4,
        onPanResponderRelease: (_, gesture) => {
          const isHorizontalSwipe =
            Math.abs(gesture.dx) >= SWIPE_DISTANCE ||
            Math.abs(gesture.vx) >= SWIPE_VELOCITY;

          if (!isHorizontalSwipe) {
            return;
          }

          if (gesture.dx < 0 || gesture.vx < -SWIPE_VELOCITY) {
            moveToAdjacentTab('next');
          } else if (gesture.dx > 0 || gesture.vx > SWIPE_VELOCITY) {
            moveToAdjacentTab('previous');
          }
        },
      }),
    [moveToAdjacentTab]
  );

  return (
    <View style={{ flex: 1 }} {...panResponder.panHandlers}>
      <Tabs
        screenOptions={{
          tabBarActiveTintColor: theme.colors.accent,
          tabBarInactiveTintColor: theme.colors.outline,
          tabBarStyle: {
            backgroundColor: theme.colors.surfaceContainerLowest,
            borderTopColor: theme.colors.outlineVariant,
            borderTopWidth: 1,
            height: 70,
            paddingBottom: 16,
            paddingTop: 8,
          },
          tabBarLabelStyle: {
            fontFamily: 'SpaceGrotesk-SemiBold',
            fontSize: 10,
            letterSpacing: 0.5,
          },
          headerTitleStyle: {
            fontFamily: 'Manrope-Bold',
            fontSize: 18,
            color: theme.colors.primary,
          },
          headerStyle: {
            backgroundColor: theme.colors.background,
          },
          headerShadowVisible: false,
        }}
      >
        <Tabs.Screen
          name="index"
          options={{
            title: 'RECORD',
            headerShown: false,
            tabBarIcon: ({ color, size }) => (
              <Ionicons name="mic-outline" size={size} color={color} />
            ),
          }}
        />
        <Tabs.Screen
          name="history"
          options={{
            title: 'HISTORY',
            headerShown: false,
            tabBarIcon: ({ color, size }) => (
              <Ionicons name="layers-outline" size={size} color={color} />
            ),
          }}
        />
        <Tabs.Screen
          name="actions"
          options={{
            title: 'ACTIONS',
            headerShown: false,
            tabBarIcon: ({ color, size }) => (
              <Ionicons name="checkmark-done-outline" size={size} color={color} />
            ),
          }}
        />
        <Tabs.Screen
          name="insights"
          options={{
            title: 'INSIGHTS',
            headerShown: false,
            tabBarIcon: ({ color, size }) => (
              <Ionicons name="analytics-outline" size={size} color={color} />
            ),
          }}
        />
        <Tabs.Screen
          name="settings"
          options={{
            title: 'SETTINGS',
            headerShown: false,
            tabBarIcon: ({ color, size }) => (
              <Ionicons name="options-outline" size={size} color={color} />
            ),
          }}
        />
      </Tabs>
    </View>
  );
}
