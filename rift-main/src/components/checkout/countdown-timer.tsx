'use client';

import { useEffect, useState } from 'react';

interface CountdownTimerProps {
  expiresAt: Date;
  onExpired?: () => void;
}

export function CountdownTimer({ expiresAt, onExpired }: CountdownTimerProps) {
  const [timeLeft, setTimeLeft] = useState<{
    minutes: number;
    seconds: number;
    expired: boolean;
  }>({ minutes: 0, seconds: 0, expired: false });

  useEffect(() => {
    function calculateTimeLeft() {
      const now = new Date().getTime();
      const expiry = new Date(expiresAt).getTime();
      const diff = expiry - now;

      if (diff <= 0) {
        setTimeLeft({ minutes: 0, seconds: 0, expired: true });
        onExpired?.();
        return;
      }

      const minutes = Math.floor(diff / (1000 * 60));
      const seconds = Math.floor((diff % (1000 * 60)) / 1000);

      setTimeLeft({ minutes, seconds, expired: false });
    }

    calculateTimeLeft();
    const interval = setInterval(calculateTimeLeft, 1000);

    return () => clearInterval(interval);
  }, [expiresAt, onExpired]);

  if (timeLeft.expired) {
    return (
      <div className="text-center">
        <div className="text-red-500 font-mono text-3xl font-bold">
          EXPIRED
        </div>
      </div>
    );
  }

  const isUrgent = timeLeft.minutes < 2;

  return (
    <div className="text-center">
      <div
        className={`font-mono text-4xl font-bold tracking-wider ${
          isUrgent ? 'text-red-500' : 'text-gray-900'
        }`}
      >
        {String(timeLeft.minutes).padStart(2, '0')}:
        {String(timeLeft.seconds).padStart(2, '0')}
      </div>
    </div>
  );
}
