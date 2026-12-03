#if ENV
    float clock = 0.35;
#else
    float clock = SkyClock();
#endif
    float phase = clock * TAU;
    float up = saturate(n.y);

    // Velvet eclipse twilight sky gradient
    float3 zenith = float3(0.015, 0.014, 0.036);
    float3 midSky = float3(0.068, 0.036, 0.088);
    float3 horSky = float3(0.260, 0.115, 0.085);
    float3 col = lerp(horSky, midSky, smoothstep(0.0, 0.25, up));
    col = lerp(col, zenith, smoothstep(0.18, 0.85, up));

    if (n.y < 0.0)
    {
        col = lerp(horSky * 0.65, float3(0.015, 0.010, 0.022), smoothstep(0.0, 0.45, saturate(-n.y)));
    }

    // Eclipse corona at a calm high-forward azimuth
    float3 sunDir = normalize(float3(0.62, 0.34, -0.70));
    float cosAng = clamp(dot(n, sunDir), -1.0, 1.0);
    float ang = acos(cosAng);

    float radius = 0.085;
    float moonDisc = 1.0 - smoothstep(radius - 0.003, radius + 0.002, ang);
    float rim = exp(-abs(ang - radius) / 0.011);

    float3 around = normalize(cross(sunDir, float3(0.0, 1.0, 0.0)));
    float3 upSun = cross(around, sunDir);
    float sunPhi = atan2(dot(n, upSun), dot(n, around));
    float streamer = 0.68 + 0.32 * sin(sunPhi * 5.0 + phase) + 0.18 * cos(sunPhi * 11.0 - phase * 2.0);
    float corona = exp(-max(ang - radius, 0.0) / 0.055) * streamer;
    float wideHalo = exp(-max(ang - radius, 0.0) / 0.24) * 0.32;

    col += float3(1.0, 0.68, 0.28) * (rim * 1.45 + corona * 0.72);
    col += float3(0.85, 0.32, 0.18) * wideHalo;
    col = lerp(col, float3(0.012, 0.010, 0.020), moonDisc);

    // Soft drifting dusk clouds lit gently around the eclipse
    float cloudBand = smoothstep(-0.04, 0.14, n.y) * (1.0 - smoothstep(0.32, 0.75, n.y));
    float drift = 0.12 * sin(phase) * ANIM_AMP;
    float cloud = smoothstep(0.46, 0.76, Fbm3(n * 3.8 + float3(drift, 0.0, -drift * 0.7)));
    float3 cloudCol = lerp(float3(0.08, 0.045, 0.095), float3(0.75, 0.34, 0.20), pow(saturate(cosAng * 0.5 + 0.5), 3.0));
    col = lerp(col, cloudCol, cloud * cloudBand * 0.55);

#if !ENV
    float3 grid = n * 155.0;
    float3 box = floor(grid);
    float3 centre = box + 0.5 + ((float3(Hash3(box), Hash3(box + 7.1), Hash3(box + 13.7)) - 0.5) * 0.55);
    float size = Hash3(box + 3.3);
    float star = step(0.955, Hash3(box + 21.3)) * (1.0 - smoothstep(0.0, 0.14 + (0.10 * size), length(grid - centre)));
    float twinkle = 0.80 + 0.20 * cos(size * TAU + phase);
    col += star * twinkle * smoothstep(0.10, 0.50, up) * (1.0 - moonDisc) * (1.0 - cloud * 0.7) * float3(0.95, 0.90, 0.88);
#endif
    return col * LEVEL;
