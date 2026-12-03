#if ENV
    float clock = 0.25;
#else
    float clock = SkyClock();
#endif
    float phase = clock * TAU;
    float up = saturate(n.y);

    // Realistic Rayleigh atmospheric gradient: deep azure zenith -> crisp sky blue -> pale horizon haze
    float3 zenith = float3(0.115, 0.345, 0.785);
    float3 midSky = float3(0.285, 0.565, 0.915);
    float3 horizonSky = float3(0.695, 0.845, 0.965);

    float3 col = lerp(horizonSky, midSky, smoothstep(0.0, 0.28, up));
    col = lerp(col, zenith, smoothstep(0.24, 0.92, up));

    if (n.y < 0.0)
    {
        float below = saturate(-n.y);
        col = lerp(horizonSky * 0.88, float3(0.24, 0.34, 0.46), smoothstep(0.0, 0.45, below));
    }

    // Mie forward-scattered afternoon sun & realistic corona glow
    float3 sunDir = normalize(float3(0.54, 0.58, -0.61));
    float cosSun = saturate(dot(n, sunDir));
    float sunDisc = smoothstep(0.9986, 0.9995, cosSun);
    float sunGlow = pow(cosSun, 12.0) * 0.26 + pow(cosSun, 128.0) * 0.45;
    col += float3(1.0, 0.94, 0.82) * sunGlow;
    col = lerp(col, float3(1.0, 0.99, 0.95), sunDisc);

    // Sunlit volumetric-style drifting cumulus & high cirrus layers
    float3 drift = float3(0.26 * sin(phase), 0.03 * cos(phase), -0.18 * sin(phase)) * ANIM_AMP;
    float3 cloudCoord = float3(n.x * 3.4, n.y * 6.8, n.z * 3.4) + drift;
    float baseCloud = Fbm3(cloudCoord);
    float detailCloud = Fbm3(cloudCoord * 2.1 - drift * 0.5);
    float puff = smoothstep(0.47, 0.77, baseCloud * 0.74 + detailCloud * 0.28);
    float cloudBand = smoothstep(0.015, 0.16, up) * (1.0 - smoothstep(0.58, 0.95, up));

    // Self-shadowing: tops warmed by sun, undersides tinted soft atmospheric steel-blue
    float sunLit = smoothstep(0.32, 0.78, baseCloud + cosSun * 0.22);
    float3 cloudShadow = float3(0.68, 0.77, 0.88);
    float3 cloudBright = float3(0.99, 0.985, 0.97) + float3(0.06, 0.04, 0.0) * pow(cosSun, 6.0);
    float3 cloudCol = lerp(cloudShadow, cloudBright, sunLit);

    col = lerp(col, cloudCol, puff * cloudBand * 0.86);

    // Soft atmospheric ground horizon scatter
    float horizonMist = exp(-abs(n.y) * 14.0) * 0.12;
    col = lerp(col, float3(0.82, 0.90, 0.97), horizonMist);

    return col * LEVEL;
