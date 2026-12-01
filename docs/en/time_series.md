# Time Series Forecasting

HAutoML supports regularly sampled univariate time series forecasting (such as hourly or daily series). To use this mode, select `time_series` as the problem type when creating a training job.

---

## Dataset Requirements

Input data for time series training must meet the following conditions:

- **Exactly one timestamp column** in the selected input features (either a datetime column or a parseable date/time string column).
- **Single, regularly sampled series**: HAutoML preserves the original sampling frequency and does not interpolate or impute missing target values.
- **Numeric target column**.
- Any **additional exogenous features** included in the input must have known values at future prediction timestamps.

---

## Automated Temporal Feature Generation

HAutoML generates causal features strictly from historical observations (never using future values to avoid data leakage):

- **Lag features**: Target values at prior time steps.
- **Rolling statistics**: Rolling mean and standard deviation computed over past target windows.

Seasonality is inferred automatically from the median sampling interval:

| Sampling Frequency | Lag Steps | Rolling Window |
|---|---|---|
| **Daily** (1 day) | `1`, `7` | `7` |
| **Hourly** (1 hour) | `1`, `24` | `24` |
| **Other** | `1` | None |

---

## Models & Evaluation

- **Candidate models**: `Ridge`, `RandomForestRegressor`, and `GradientBoostingRegressor`.
- **Metrics**: `mse`, `mae`, `rmse` (default), and `r2`.
- **Cross-validation**: Expanding-window chronological splits (3 folds for fewer than 200 rows; 5 folds for 200 or more rows), ensuring validation data always follows training data.

---

## Making Predictions { #du-doan }

After training, the model retains the tail of the training series. When calling the prediction API, send only the **future timestamps** you wish to forecast (along with any exogenous columns):

```json
{
  "data": [
    { "date": "2026-05-01" },
    { "date": "2026-05-02" }
  ]
}
```

Forecasting runs **recursively**: each predicted step is fed back as history for the following step.

!!! warning "Forecasting Limits"
    - Requested timestamps must fall after the final training timestamp and align with multiples of the sampling interval.
    - Forecasting is capped at **365 steps** beyond the last training timestamp.
    - Because predictions are recursive, forecast error may accumulate over longer horizons.

